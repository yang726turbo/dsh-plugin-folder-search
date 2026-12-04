/**
 * Client half of the folder-search bundle.
 *
 * One context-menu contribution on the workspace file tree's `directory`
 * target adds a "Find in folder" action; its run opens the `folder-search`
 * page in the right Sidebar with the folder as navigation parameters. The
 * page searches file CONTENTS inside that folder through this bundle's
 * authenticated `/api/folder-search` route (packaged ripgrep, fixed-string,
 * case-insensitive), lists the matching files with their matched lines, and
 * opens a file — or a line — in the Sidebar's preview.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-folder-search',
  factory(require) {
    const React = require('react')
    const { createElement: h, Fragment, useCallback, useEffect, useRef, useState } = React

    /** This implementation's identity in the tab system, and the page kind it opens. */
    const ID = 'dsh-plugin-folder-search'
    const KIND = 'folder-search'

    /** This package's copy namespace. */
    const NS = 'folderSearch'

    /** Simplified Chinese dictionary and key-set source of truth. */
    const zh = {
      'type.label': '文件夹搜索',
      'menu.find': '在文件夹中查找',
      'menu.findError': '无法打开文件夹搜索',
      'search.placeholder': '搜索文件内容',
      'search.clear': '清空搜索',
      'search.matchCase': '区分大小写',
      'search.matchWord': '全词匹配',
      'status.running': '正在搜索…',
      'status.results': '{hits} 处匹配 · {files} 个文件',
      'status.empty': '没有匹配项',
      'status.truncated': '匹配超过上限，只显示了一部分；请缩小关键词。',
      'status.incomplete': '部分文件未能读取，结果可能不完整。',
      'status.failed': '搜索失败：{message}',
      'status.retry': '重试',
      'status.openFailed': '没有可以打开此文件的查看器。',
      'hint.start': '在文件树中右键一个文件夹，选择“在文件夹中查找”。',
      'hint.type': '输入关键词，搜索此文件夹内文件的内容。',
      'hint.noWorkspace': '这个会话没有工作区目录。',
      'error.outside': '所选文件夹不在当前工作区内，无法搜索。',
      'error.unavailable': '文件夹搜索组件不可用。',
    }

    /** English dictionary, checked against the Chinese key set. */
    const en = {
      'type.label': 'Folder search',
      'menu.find': 'Find in folder',
      'menu.findError': 'Folder search could not open',
      'search.placeholder': 'Search file contents',
      'search.clear': 'Clear search',
      'search.matchCase': 'Match case',
      'search.matchWord': 'Match whole word',
      'status.running': 'Searching…',
      'status.results': '{hits} matches in {files} files',
      'status.empty': 'No matches',
      'status.truncated': 'More matched than the search returns; only some are shown. Narrow the search.',
      'status.incomplete': 'Some files could not be read, so results may be incomplete.',
      'status.failed': 'Search failed: {message}',
      'status.retry': 'Retry',
      'status.openFailed': 'No viewer can open this file.',
      'hint.start': 'Right-click a folder in the file tree and pick “Find in folder”.',
      'hint.type': 'Type to search file contents inside this folder.',
      'hint.noWorkspace': 'This session has no workspace directory.',
      'error.outside': 'The chosen folder is outside this workspace, so it cannot be searched.',
      'error.unavailable': 'The folder search view is unavailable.',
    }

    // ----- Address grammar, copied from @deepseek-ai/dsh-util-workspace-path -----

    /** Component-encode one id or path segment, keeping `:` literal for drive letters. */
    const encodeSegment = (segment) => encodeURIComponent(segment).replace(/%3A/gi, ':')

    /** Encode a `/`-separated path segment by segment. */
    const encodePath = (path) => path.split('/').map(encodeSegment).join('/')

    /** Whether a path is absolute in either spelling the Host accepts. */
    const isAbsolutePath = (path) => path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')

    /**
     * The address of a file read through one Session.
     * @param sessionId - the Session whose Host workspace resolves the path.
     * @param path - absolute or workspace-relative `/`-separated path.
     * @returns the `dsh-resource://file/session/<sessionId>/<path>` address.
     */
    const sessionFileAddress = (sessionId, path) => {
      const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
      return `dsh-resource://file/session/${encodeSegment(sessionId)}/${encodePath(normalized)}`
    }

    /**
     * The address for a path as the tree holds it: workspace-relative, or
     * absolute inside the Session's workspace, becomes a `session`-scoped
     * address with the root stripped.
     * @param sessionId - the Session the path is read in.
     * @param cwd - that Session's workspace root, when known.
     * @param path - absolute or workspace-relative path, in either separator spelling.
     * @returns the `dsh-resource://file/…` address.
     */
    const fileAddressFor = (sessionId, cwd, path) => {
      const normalized = path.replace(/\\/g, '/')
      if (!isAbsolutePath(normalized)) return sessionFileAddress(sessionId, normalized)
      const root = cwd === undefined ? '' : cwd.replace(/\\/g, '/').replace(/\/+$/, '')
      if (root !== '' && normalized === root) return sessionFileAddress(sessionId, '')
      if (root !== '' && normalized.startsWith(`${root}/`)) return sessionFileAddress(sessionId, normalized.slice(root.length + 1))
      return sessionFileAddress(sessionId, normalized)
    }

    // ----- Path keys, copied from the files plugin's tree helpers -----

    /** A tree root's key: the path without its trailing separators. */
    const treeRootKey = (path) => path.replace(/\\/g, '/').replace(/[/\\]+$/, '')

    /** The `/`-joined child of a parent key and a name. */
    const childKey = (parent, name) => `${parent.replace(/[/\\]+$/, '')}/${name}`

    /**
     * A folder's path relative to the workspace root.
     * @param folder - absolute folder path.
     * @param cwd - the Session's workspace root.
     * @returns the `/`-separated relative path, `''` for the root itself, or `undefined` when the folder is outside the workspace.
     */
    const relativeUnder = (folder, cwd) => {
      const key = treeRootKey(folder)
      const root = treeRootKey(cwd)
      if (root === '' || key === '') return undefined
      if (key === root) return ''
      if (key.startsWith(`${root}/`)) return key.slice(root.length + 1)
      return undefined
    }

    // ----- The content search -----

    /**
     * Mark each occurrence of the query inside one line, ignoring case, as a `<mark>`.
     * @param text - the matched line's text.
     * @param query - the literal query; metacharacters are escaped.
     * @returns the line, as text or as text and `<mark>` segments.
     */
    const highlightText = (text, query, matchCase, matchWord) => {
      const needle = query.trim()
      if (needle === '' || text === '') return text
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const body = matchWord ? `(?<!\\w)${escaped}(?!\\w)` : escaped
      const pattern = new RegExp(body, matchCase ? 'gu' : 'giu')
      const parts = []
      let at = 0
      for (const match of text.matchAll(pattern)) {
        if (match.index > at) parts.push(text.slice(at, match.index))
        parts.push(h('mark', { key: match.index, className: 'fsx-mark' }, match[0]))
        at = match.index + match[0].length
      }
      if (parts.length === 0) return text
      if (at < text.length) parts.push(text.slice(at))
      return parts
    }

    /**
     * One content search through this bundle's authenticated route.
     *
     * The route resolves the Session's workspace root on the Host, runs the
     * packaged ripgrep inside the folder, and answers `{ files, total,
     * truncated, incomplete }`; a non-2xx response carries `{ code, message }`.
     * Aborting `signal` cancels the request, and the Host cancels its process.
     * @param sessionId - Session whose workspace bounds the search.
     * @param query - the trimmed query; a fixed literal, matched case-insensitively.
     * @param folder - absolute folder path inside that workspace.
     * @param signal - the search's lifetime.
     * @returns the answer, or why the route could not search.
     */
    const searchContents = async (sessionId, query, folder, signal, options) => {
      const url = new URL('api/folder-search', document.baseURI)
      url.searchParams.set('session', sessionId)
      url.searchParams.set('folder', folder)
      url.searchParams.set('q', query)
      if (options?.matchCase === true) url.searchParams.set('case', '1')
      if (options?.matchWord === true) url.searchParams.set('word', '1')
      let response
      try {
        response = await fetch(url, { signal })
      } catch (error) {
        if (signal.aborted) throw error
        return { ok: false, error: { code: 'folder-search/network', message: String(error?.message ?? error) } }
      }
      let body
      try {
        body = await response.json()
      } catch (error) {
        body = undefined
      }
      if (!response.ok) {
        return {
          ok: false,
          error: {
            code: typeof body?.code === 'string' ? body.code : `http-${response.status}`,
            message: typeof body?.message === 'string' ? body.message : response.statusText,
          },
        }
      }
      return { ok: true, value: body }
    }

    // ----- Glyphs -----

    /** The magnifier the context menu and the search bar draw, on `currentColor`. */
    function FindGlyph({ size = 14 }) {
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', focusable: 'false',
      }, h('path', {
        d: 'M10.35 10.35L14 14M11.5 7A4.5 4.5 0 1 1 2.5 7a4.5 4.5 0 0 1 9 0Z',
        fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round',
      }))
    }

    /** The context-menu icon renderer: an image source when the action carries one, else the magnifier. */
    function FindMenuIcon(props) {
      const src = props?.icon?.src
      if (typeof src === 'string' && src !== '') {
        return h('img', { src, width: 14, height: 14, alt: '', 'aria-hidden': 'true' })
      }
      return h(FindGlyph, { size: 14 })
    }

    /** The folder glyph the tab chip draws, on `currentColor`. */
    function FolderGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false',
        style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-tertiary)', marginRight: '4px' },
      }, h('path', {
        d: 'M1.75 3.75A1 1 0 0 1 2.75 2.75h2.9a1 1 0 0 1 .77.36l.86 1.04h5.97a1 1 0 0 1 1 1v6.85a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1V3.75Z',
        fill: 'currentColor',
      }))
    }

    // ----- The page -----

    /** The styles, kept under this plugin's `fsx-` prefix and mounted with the page. */
    const CSS = [
      '.fsx-page{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;height:100%;min-height:0;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:1.5}',
      '.fsx-header{display:flex;flex:0 0 auto;gap:4px;align-items:center;box-sizing:border-box;height:38px;padding:0 6px 0 16px;border-bottom:0.5px solid var(--dsw-alias-border-l3)}',
      '.fsx-path{margin:0 12px 0 0;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--dsw-alias-label-tertiary);background:transparent;border:0;padding:2px 4px;cursor:default}',
      '.fsx-pathName{color:var(--dsw-alias-label-primary);font-weight:500}',
      '.fsx-bar{flex:0 0 auto;box-sizing:border-box;height:42px;padding:8px 8px 4px}',
      '.fsx-field{display:flex;gap:2px;align-items:center;box-sizing:border-box;height:100%;padding:0 2px;background:var(--dsw-alias-bg-layer-1);border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md)}',
      '.fsx-field:focus-within{border-color:var(--dsw-alias-state-business-primary)}',
      '.fsx-lead{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:24px;height:24px;padding:4px;color:var(--dsw-alias-label-tertiary)}',
      '.fsx-input{flex:1 1 auto;min-width:0;padding:0 4px;color:var(--dsw-alias-label-primary);font:inherit;background:transparent;border:none;outline:none}',
      '.fsx-input::placeholder{color:var(--dsw-alias-label-dimmed)}',
      '.fsx-input::-webkit-search-cancel-button{display:none}',
      '.fsx-clear{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:24px;height:24px;padding:4px;color:var(--dsw-alias-label-secondary);background:transparent;border:0;border-radius:var(--dsw-radius-md);cursor:pointer}',
      '.fsx-clear svg{width:14px;height:14px}',
      '.fsx-toggle{flex:0 0 auto;min-width:24px;height:24px;padding:0 4px;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;font-weight:600;background:transparent;border:0;border-radius:var(--dsw-radius-md);cursor:pointer}',
      '@media(hover:hover){.fsx-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.fsx-toggle[aria-pressed="true"]{color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-bg-layer-2)}',
      '@media(hover:hover){.fsx-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.fsx-status{display:flex;flex:0 0 auto;gap:6px;align-items:center;min-height:18px;margin:0;padding:2px 18px 0;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12)}',
      '.fsx-statusLine{display:block;min-width:0}',
      '.fsx-note{margin:0;padding:3px 10px;color:var(--dsw-alias-label-tertiary);font-size:12px}',
      '.fsx-results{flex:1 1 auto;min-height:0;margin-right:2px;padding:8px 0 8px 8px;overflow:auto;scrollbar-gutter:stable}',
      '.fsx-failure{display:flex;flex-direction:column;gap:6px;align-items:flex-start;padding:6px 0 6px 10px}',
      '.fsx-retry{padding:2px 10px;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;background:transparent;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);cursor:pointer}',
      '@media(hover:hover){.fsx-retry:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.fsx-spin{flex:none;width:12px;height:12px;box-sizing:border-box;border:1.5px solid var(--dsw-alias-border-l3);border-top-color:var(--dsw-alias-state-business-primary);border-radius:50%;animation:fsx-rotate 0.8s linear infinite}',
      '@keyframes fsx-rotate{to{transform:rotate(360deg)}}',
      '@media(prefers-reduced-motion:reduce){.fsx-spin{animation:none}}',
      '.fsx-group{display:flex;flex-direction:column;min-width:0;margin:0 0 2px}',
      '.fsx-file{display:flex;gap:6px;align-items:baseline;min-width:0;width:100%;padding:5px 10px;color:inherit;font:inherit;text-align:left;background:transparent;border:0;border-radius:var(--dsw-radius-md);cursor:pointer}',
      '.fsx-fileName{flex:0 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-weight:500}',
      '.fsx-fileDir{flex:0 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--dsw-alias-label-tertiary);font-size:12px}',
      '.fsx-fileCount{flex:none;margin-left:auto;padding:0 5px;color:var(--dsw-alias-label-tertiary);font-size:11px;background:var(--dsw-alias-bg-layer-2);border-radius:4px}',
      '.fsx-hit{display:flex;gap:8px;align-items:baseline;min-width:0;width:100%;padding:3px 10px 3px 18px;color:inherit;font:inherit;text-align:left;background:transparent;border:0;border-radius:var(--dsw-radius-md);cursor:pointer}',
      '.fsx-lineNo{flex:none;min-width:34px;color:var(--dsw-alias-label-tertiary);font-size:11px;text-align:right;font-variant-numeric:tabular-nums}',
      '.fsx-snippet{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.fsx-mark{color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);border-radius:2px}',
      '@media(hover:hover){.fsx-file:hover,.fsx-hit:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    ].join('\n')

    /**
     * The `folder-search` page body.
     *
     * The folder is the path the opening navigation carried; the query is view
     * state kept in the component. A settled search keeps its answer while a
     * newer one runs, and a failure draws its reason with a retry control.
     * @param props - the tab seat's runtime props plus this registration's inject face.
     * @returns the page.
     */
    function FolderSearchBody(props) {
      const { useTabInfo, sessionId, useSessions, t, useContextMenu, search, notify } = props
      // The props composition is fixed for one registration's lifetime, so the guards and the
      // conditional hooks below keep a degraded seat visible as a message instead of a crashed
      // tab; their condition never changes between renders of the same body.
      if (typeof useTabInfo !== 'function' || typeof search !== 'function' || typeof t !== 'function') {
        return h('div', { className: 'fsx-page' }, h('p', { className: 'fsx-note', role: 'alert' },
          typeof t === 'function' ? t('error.unavailable') : 'Folder search is unavailable.'))
      }
      const translate = (key, values) => t(key, values)
      const { tab, panel } = useTabInfo()
      const cwd = typeof useSessions === 'function' ? useSessions((sessions) => sessions.byId[sessionId]?.cwd) : undefined
      const params = tab.navigation.params
      const folder = params !== undefined && typeof params.path === 'string' && params.path !== '' ? params.path : undefined
      const input = useRef(null)
      const results = useRef(null)
      const [query, setQuery] = useState('')
      const [matchCase, setMatchCase] = useState(false)
      const [matchWord, setMatchWord] = useState(false)
      const [retry, setRetry] = useState(0)
      // `{ phase: 'idle' }` before anything, `running` while a search is under way with the
      // last answer still drawn, and `settled` with the answer or the failure.
      const [searchState, setSearchState] = useState({ phase: 'idle' })

      // A new folder or a new query starts at the top of the results.
      useEffect(() => {
        if (results.current !== null) results.current.scrollTop = 0
      }, [folder, query])

      // A different folder or workspace drops the previous scope's answer and label first.
      useEffect(() => { setSearchState({ phase: 'idle' }) }, [folder, cwd])

      // One search at a time, debounced: a newer query or folder aborts the running one.
      useEffect(() => {
        const trimmed = query.trim()
        if (folder === undefined || cwd === undefined || trimmed === '') {
          setSearchState({ phase: 'idle' })
          return undefined
        }
        const controller = new AbortController()
        const timer = setTimeout(() => {
          // The last answer stays drawn while the new one runs, except a failure, which the
          // running search replaces rather than sitting beside the spinner.
          setSearchState((previous) => ({ phase: 'running', result: previous.result?.ok === true ? previous.result : undefined }))
          search(sessionId, trimmed, folder, controller.signal, { matchCase, matchWord }).then((answer) => {
            if (controller.signal.aborted) return
            setSearchState({ phase: 'settled', result: answer })
          }, (error) => {
            if (controller.signal.aborted) return
            setSearchState({
              phase: 'settled',
              result: { ok: false, error: { code: 'folder-search/failed', message: String(error?.message ?? error) } },
            })
          })
        }, 200)
        return () => { clearTimeout(timer); controller.abort() }
      }, [folder, cwd, query, sessionId, search, retry, matchCase, matchWord])

      // The field takes the keyboard when the page opens and when the folder or its workspace arrives.
      useEffect(() => { input.current?.focus() }, [folder, cwd])

      // The page's refresh shortcut runs the current search again, dropping a drawn failure first.
      useEffect(() => tab.actions.bindCommands({
        refresh: () => {
          setSearchState({ phase: 'running', result: undefined })
          setRetry((value) => value + 1)
        },
      }), [tab.actions])

      const settled = searchState.phase === 'settled' ? searchState.result : undefined
      const running = searchState.phase === 'running'
      const drawn = settled ?? (running ? searchState.result : undefined)
      const failed = settled !== undefined && !settled.ok ? settled.error : undefined
      const outside = (folder !== undefined && cwd !== undefined && relativeUnder(folder, cwd) === undefined)
        || failed?.code === 'outside-workspace'

      /** Why a search failed, in terms the reader can act on. */
      const failureMessage = (error) => {
        if (error.code === 'folder-search/failed' || error.code === 'folder-search/network') return String(error.message)
        if (error.message !== undefined && error.message !== '') return String(error.message)
        return String(error.code ?? 'unknown')
      }

      const openFile = useCallback((relative, line) => {
        const absolute = childKey(treeRootKey(cwd), relative)
        const address = fileAddressFor(sessionId, cwd, absolute)
        try {
          if (line === undefined) {
            if (panel.isFloating) tab.actions.openResource(address)
            else tab.actions.openResource(address, { paneId: panel.id })
          } else if (panel.isFloating) {
            tab.actions.openResource(address, { params: { line } })
          } else {
            tab.actions.openResource(address, { paneId: panel.id, params: { line } })
          }
        } catch (error) {
          if (typeof notify === 'function') notify(translate('status.openFailed'))
        }
      }, [tab.actions, panel.id, panel.isFloating, sessionId, cwd, notify, t])

      // The file rows keep the shared context menu (reveal, copy path) for their absolute path.
      const getTrigger = typeof useContextMenu === 'function' ? useContextMenu().getTriggerProps : undefined
      const fileTrigger = useCallback((relative) => {
        if (typeof getTrigger !== 'function') return {}
        return getTrigger({ kind: 'file', value: { sessionId, path: childKey(treeRootKey(cwd), relative), paneId: panel.id } })
      }, [getTrigger, sessionId, cwd, panel.id])

      // Paths render relative to the searched folder; the absolute path keeps the address.
      const folderRel = folder !== undefined && cwd !== undefined ? relativeUnder(folder, cwd) : undefined
      const displayOf = (relative) => folderRel !== undefined && folderRel !== '' && relative.startsWith(`${folderRel}/`)
        ? relative.slice(folderRel.length + 1)
        : relative
      // The answer's files are trusted by shape; sort them by path so a repeated search
      // keeps one order, and drop anything without matches rather than throwing.
      const groups = drawn?.ok === true && Array.isArray(drawn.value?.files)
        ? drawn.value.files
          .filter((file) => file !== null && typeof file?.path === 'string' && Array.isArray(file.matches))
          .slice()
          .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
        : []

      const onKeyDown = (event) => {
        if (event.key === 'Escape' && query !== '') setQuery('')
        else if (event.key === 'ArrowDown') {
          const first = results.current?.querySelector('button')
          if (first !== null && first !== undefined) { event.preventDefault(); first.focus() }
        }
      }

      // The results' rows are ordinary buttons; ↑/↓ walks them, ↑ on the first and Escape return to the field.
      const onResultsKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          input.current?.focus()
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        const container = results.current
        if (container === null) return
        const buttons = [...container.querySelectorAll('button')]
        if (buttons.length === 0) return
        const index = buttons.indexOf(document.activeElement)
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (index <= 0) input.current?.focus()
          else buttons[index - 1].focus()
          return
        }
        if (index < 0) { event.preventDefault(); buttons[0].focus() }
        else if (index < buttons.length - 1) { event.preventDefault(); buttons[index + 1].focus() }
      }

      const status = () => {
        if (folder === undefined) return translate('hint.start')
        if (cwd === undefined) return translate('hint.noWorkspace')
        if (outside) return translate('error.outside')
        if (query.trim() === '') return translate('hint.type')
        // A failure draws in the results' place with its retry control, never an empty result.
        if (failed !== undefined) return null
        if (drawn?.ok) {
          const hits = typeof drawn.value.total === 'number' ? drawn.value.total : 0
          const files = Array.isArray(drawn.value.files) ? drawn.value.files.length : 0
          return hits === 0
            ? translate('status.empty')
            : translate('status.results', { hits: String(hits), files: String(files) })
        }
        if (running) return translate('status.running')
        return null
      }

      const folderKey = folder === undefined ? undefined : treeRootKey(folder)
      const folderName = folderKey === undefined || folderKey === '' ? undefined : folderKey.slice(folderKey.lastIndexOf('/') + 1)
      const folderAbove = folderKey === undefined || folderName === undefined || folderKey === folderName ? '' : folderKey.slice(0, folderKey.length - folderName.length)

      return h('div', { className: 'fsx-page' },
        h('style', null, CSS),
        h('div', { className: 'fsx-header' },
          folder === undefined ? h('span', { className: 'fsx-path' }, translate('type.label')) : h('span', {
            className: 'fsx-path', title: folder,
            ...(typeof getTrigger !== 'function' ? {} : getTrigger({ kind: 'directory', value: { sessionId, path: folder } })),
          }, h('span', null, folderAbove), h('span', { className: 'fsx-pathName' }, folderName)),
        ),
        h('div', { className: 'fsx-bar' },
          h('div', { className: 'fsx-field' },
            h('span', { className: 'fsx-lead' }, h(FindGlyph)),
            h('input', {
              ref: input, type: 'search', className: 'fsx-input', value: query,
              placeholder: translate('search.placeholder'), 'aria-label': translate('search.placeholder'),
              spellCheck: false, autoComplete: 'off',
              disabled: folder === undefined || cwd === undefined,
              onChange: (event) => { setQuery(event.target.value) },
              onKeyDown,
            }),
            h('button', {
              type: 'button', className: 'fsx-toggle', 'aria-pressed': matchCase, 'aria-label': translate('search.matchCase'),
              title: translate('search.matchCase'), onClick: () => { setMatchCase((value) => !value) },
            }, 'Aa'),
            h('button', {
              type: 'button', className: 'fsx-toggle', 'aria-pressed': matchWord, 'aria-label': translate('search.matchWord'),
              title: translate('search.matchWord'), onClick: () => { setMatchWord((value) => !value) },
            }, 'ab'),
            query === '' ? null : h('button', {
              type: 'button', className: 'fsx-clear', 'aria-label': translate('search.clear'),
              onClick: () => { setQuery(''); input.current?.focus() },
            }, h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
              h('path', { d: 'm4 4 8 8M12 4l-8 8', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round' }))),
          ),
        ),
        h('p', { className: 'fsx-status', 'aria-live': 'polite' },
          running ? h('span', { className: 'fsx-spin', role: 'progressbar', 'aria-label': translate('status.running') }) : null,
          h('span', { className: 'fsx-statusLine' }, status()),
        ),
        failed !== undefined && !outside ? h('div', { className: 'fsx-failure' },
          h('p', { className: 'fsx-note', role: 'alert' }, translate('status.failed', { message: failureMessage(failed) })),
          h('button', {
            type: 'button', className: 'fsx-retry', onClick: () => {
              setSearchState({ phase: 'running', result: undefined })
              setRetry((value) => value + 1)
            },
          }, translate('status.retry')),
        ) : null,
        drawn?.ok === true && drawn.value.truncated === true ? h('p', { className: 'fsx-note' }, translate('status.truncated')) : null,
        drawn?.ok === true && drawn.value.incomplete === true ? h('p', { className: 'fsx-note' }, translate('status.incomplete')) : null,
        groups.length === 0 ? null : h('div', {
          className: 'fsx-results', ref: results, role: 'list', onKeyDown: onResultsKeyDown,
          ...(running ? { 'aria-busy': true } : {}),
        }, groups.map((file) => {
          const display = displayOf(file.path)
          const cut = display.lastIndexOf('/')
          return h('div', { className: 'fsx-group', key: file.path, role: 'listitem' },
            h('button', {
              type: 'button', className: 'fsx-file', title: file.path,
              ...fileTrigger(file.path),
              onClick: () => { openFile(file.path) },
            },
              h('span', { className: 'fsx-fileName' }, cut < 0 ? display : display.slice(cut + 1)),
              cut < 0 ? null : h('span', { className: 'fsx-fileDir' }, display.slice(0, cut)),
              h('span', { className: 'fsx-fileCount' }, String(file.matches.length)),
            ),
            file.matches.map((hit) => h('button', {
              type: 'button', className: 'fsx-hit', key: `${file.path}:${hit.line}`, title: hit.text,
              onClick: () => { openFile(file.path, hit.line) },
            },
              h('span', { className: 'fsx-lineNo' }, typeof hit.line === 'number' && hit.line > 0 ? String(hit.line) : ''),
              h('span', { className: 'fsx-snippet' }, highlightText(hit.text, query, matchCase, matchWord)),
            )),
          )
        })),
      )
    }

    /**
     * The chip title: the folder glyph and the folder's name, or the type's label without a folder.
     * @param props - the title seat's runtime props.
     * @returns the glyph followed by the chip's text.
     */
    function FolderSearchTitle(props) {
      const { useTabInfo } = props
      if (typeof useTabInfo !== 'function') return null
      const { tab } = useTabInfo()
      const params = tab.navigation.params
      const path = params !== undefined && typeof params.path === 'string' && params.path !== '' ? treeRootKey(params.path) : undefined
      const name = path === undefined || path === '' ? undefined : path.slice(path.lastIndexOf('/') + 1)
      return h(Fragment, null, h(FolderGlyph), name === undefined ? tab.title : name)
    }

    // ----- Registration -----

    /** Required browser services: copy, the slot registry, the right Sidebar's registry and controller, and the context menu. */
    return {
      inject: ['contextMenus', 'locale', 'sidebarRight', 'sidebarRightTabs', 'slots'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'folder-search: dictionaries')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID,
          kind: KIND,
          priority: 'extension',
          keepMounted: true,
          title: () => t('type.label'),
        }), 'folder-search: tab type')
        const face = () => ({
          search: searchContents,
          notify: (text) => { ctx.contextMenus.notify(text, false) },
        })
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: ID, locale: NS, inject: face },
          FolderSearchBody,
        )), 'folder-search: tab body')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab.title', key: ID },
          FolderSearchTitle,
        )), 'folder-search: tab title')
        ctx.effect(() => ctx.contextMenus.register({
          id: 'folder-search.directory',
          target: 'directory',
          order: 300,
          resolve: ({ path }) => [
            {
              id: 'findInFolder',
              icon: { key: 'folder-search.find' },
              label: t('menu.find'),
              separatorBefore: true,
              failureLabel: t('menu.findError'),
              run: () => { ctx.sidebarRight.openTab(KIND, { params: { path } }) },
            },
          ],
        }), 'folder-search: directory menu')
        ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register(
          { name: 'contextMenu.icon', key: 'folder-search.find' },
          FindMenuIcon,
        )), 'folder-search: menu icon')
      },
    }
  },
})
