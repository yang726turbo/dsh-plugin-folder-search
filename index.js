/**
 * Host half of the folder-search bundle: one authenticated `/api/folder-search`
 * Fetch route that runs the packaged ripgrep's content search inside one
 * Session's folder.
 *
 * The route is registered on the shared API channel through
 * `ctx.connection.fetch`, so the connection service authenticates the browser
 * peer exactly as it does for `/api/file`; only owner peers reach it. The
 * session id names the Session whose workspace root bounds the search, and the
 * folder argument must sit inside that root.
 */
import { resolve } from 'node:path'
import { readRipgrepLines, spawnRipgrep } from './rg.js'

/** This route's exact path on the shared API channel. */
const ROUTE = '/api/folder-search'

/** Budgets on one search: files with matches, matches, line text, and the process. */
const MAX_FILES = 4000
const MAX_MATCHES = 1200
const MAX_LINE_CHARS = 280
const TIMEOUT_MS = 30_000
const GRACE_MS = 3000
const STDERR_MAX_BYTES = 65_536

/** VCS metadata never contributes matches. */
const VCS_NAMES = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']

/** Build output and dependency trees stay out, as the shipped name search's defaults do. */
const DEFAULT_EXCLUDES = ['node_modules', 'dist', 'build', 'coverage', '.next', '.turbo', '.pnpm-store', '.yarn']

/** Required Host services: authentication, Session identity, its directory, and the process spawner. */
export const inject = ['connection', 'sessions', 'workingDirectory', 'subprocess']

/**
 * One JSON response.
 * @param status - HTTP status.
 * @param body - JSON-serializable payload.
 * @returns the response with the no-store JSON headers.
 */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** A tree root's key: the path without its trailing separators. */
function treeRootKey(path) {
  return path.replace(/\\/g, '/').replace(/[/\\]+$/, '')
}

/**
 * A folder's path relative to the workspace root.
 * @param folder - absolute folder path.
 * @param root - the Session's workspace root.
 * @returns the `/`-separated relative path, `''` for the root itself, or `undefined` when outside the workspace.
 */
function relativeUnder(folder, root) {
  const key = treeRootKey(folder)
  const base = treeRootKey(root)
  if (base === '' || key === '') return undefined
  if (key === base) return ''
  if (key.startsWith(`${base}/`)) return key.slice(base.length + 1)
  return undefined
}

/** Quote a name or path as a literal rg glob component, not a pattern. */
function exclusion(path) {
  const literal = path.replace(/[\\*?[\]{}!]/g, '\\$&')
  return `--glob=!${path.includes('/') ? '/' : ''}${literal}`
}

/**
 * Search file contents inside one folder through packaged ripgrep.
 *
 * Files, their matching lines, the query, and the process budgets are the
 * caller's; this function owns the argv, the JSON record parsing, the abort
 * deadline, and the exit-code interpretation. A query is a fixed literal and
 * matches case-insensitively. A non-zero exit other than 1 (no matches) and 2
 * (partial results) is a response failure.
 * @param ctx - Host context carrying the subprocess provider.
 * @param request - the authenticated route request.
 * @returns the JSON response: `{ files, total, truncated, incomplete }` or a failure.
 */
async function searchFolder(ctx, request) {
  const params = new URL(request.url).searchParams
  const sessionId = params.get('session')
  const folder = params.get('folder')
  const query = params.get('q')?.trim()
  const matchCase = params.get('case') === '1'
  const matchWord = params.get('word') === '1'
  if (sessionId === null || sessionId === '') return json(400, { code: 'bad-request', message: 'missing session' })
  const absolute = folder !== null && (folder.startsWith('/') || /^[A-Za-z]:[/\\]/.test(folder) || folder.startsWith('\\\\'))
  if (!absolute) return json(400, { code: 'bad-request', message: 'absolute folder required' })
  if (folder.split(/[/\\]+/).includes('..')) return json(400, { code: 'bad-request', message: 'parent segments are not allowed' })
  if (query === undefined || query === '') return json(400, { code: 'bad-request', message: 'missing query' })
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) return json(404, { code: 'no-session', message: 'Session is not open' })
  const root = resolve(ctx.workingDirectory.get(session))
  const rel = relativeUnder(resolve(folder), root)
  if (rel === undefined) return json(403, { code: 'outside-workspace', message: 'Folder is outside the Session workspace' })
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, TIMEOUT_MS)
  const signal = AbortSignal.any([request.signal, controller.signal])
  const files = new Map()
  let total = 0
  let stopped = false
  try {
    const handle = await spawnRipgrep(ctx.subprocess, {
      argv: [
        '--json', '--fixed-strings', '--path-separator=/', '--max-filesize=2M',
        ...(matchCase ? ['--case-sensitive'] : ['--ignore-case']),
        ...(matchWord ? ['--word-regexp'] : []),
        ...[...VCS_NAMES, ...DEFAULT_EXCLUDES].map(exclusion),
        '-e', query,
        ...(rel === '' ? [] : ['--', rel]),
      ],
      cwd: root,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: STDERR_MAX_BYTES } },
      graceMs: GRACE_MS,
      signal,
    })
    const run = await readRipgrepLines(handle, '\n', (line) => {
      let record
      try { record = JSON.parse(line) } catch { return true }
      if (record?.type !== 'match') return true
      const data = record.data ?? {}
      const path = typeof data.path?.text === 'string' ? data.path.text : undefined
      if (path === undefined) return true
      let entry = files.get(path)
      if (entry === undefined) {
        if (files.size >= MAX_FILES) { stopped = true; return false }
        entry = { path, matches: [] }
        files.set(path, entry)
      }
      const text = typeof data.lines?.text === 'string'
        ? data.lines.text.replace(/\r?\n$/, '')
        : typeof data.lines?.bytes === 'string'
          // A line that is not valid UTF-8 arrives base64-encoded; decode it lossily so the
          // row still shows a snippet instead of an empty one.
          ? Buffer.from(data.lines.bytes, 'base64').toString('utf8').replace(/\r?\n$/, '')
          : ''
      entry.matches.push({
        line: typeof data.line_number === 'number' ? data.line_number : 0,
        text: text.slice(0, MAX_LINE_CHARS),
      })
      total += 1
      if (total >= MAX_MATCHES) { stopped = true; return false }
      return true
    })
    const stderr = handle.collected.stderr?.readFrom(0).text.trim() ?? ''
    const { outcome, stopped: early } = run
    if (early) stopped = true
    // A deadline or a gone request ends the process with a signal; report that cause, not the
    // exit facts, so the page can say the search timed out instead of quoting rg.
    if (controller.signal.aborted) {
      return json(504, { code: 'search-timeout', message: `Search timed out after ${String(TIMEOUT_MS)}ms` })
    }
    if (request.signal.aborted) return json(499, { code: 'cancelled', message: 'Request cancelled' })
    // Exit 0 has matches, 1 has none, and 2 reports partial results; an early stop is how an
    // owned termination ends. Anything else is a provider failure.
    if (!stopped && (outcome.signal !== null || (outcome.exitCode !== 0 && outcome.exitCode !== 1 && outcome.exitCode !== 2))) {
      const detail = stderr.length > 0 ? `: ${stderr}` : ''
      return json(502, {
        code: 'search-failed',
        message: `ripgrep exited with code ${String(outcome.exitCode)} and signal ${String(outcome.signal)}${detail}`,
      })
    }
    return json(200, {
      files: [...files.values()],
      total,
      truncated: stopped,
      incomplete: outcome.exitCode === 2,
    })
  } catch (error) {
    if (controller.signal.aborted) {
      return json(504, { code: 'search-timeout', message: `Search timed out after ${String(TIMEOUT_MS)}ms` })
    }
    if (request.signal.aborted) return json(499, { code: 'cancelled', message: 'Request cancelled' })
    return json(502, { code: 'search-failed', message: String(error?.message ?? error) })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Register the content-search route.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: request => searchFolder(ctx, request),
  }), 'folder-search: content search route')
}
