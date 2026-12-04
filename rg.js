/**
 * Packaged ripgrep resolution and streaming execution, copied from
 * `@deepseek-ai/dsh-util-ripgrep` (MIT) so this linked bundle needs no bare
 * import outside its own directory: a linked package cannot resolve packages
 * that live inside the dsh installation.
 *
 * The executable is the platform `@vscode/ripgrep-*` binary resolved against
 * the dsh installation, with Electron's `app.asar` mapped to
 * `app.asar.unpacked`, exactly as the shipped library resolves it.
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, parse } from 'node:path'

let rgPathPromise

/**
 * Resolve the packaged executable lazily, once per process.
 * @returns the packaged ripgrep executable's absolute path.
 */
export function resolveRgPath() {
  rgPathPromise ??= Promise.resolve().then(() => {
    const binary = process.platform === 'win32' ? 'rg.exe' : 'rg'
    const platformPkg = `@vscode/ripgrep-${process.platform}-${process.arch}`
    const installed = process.env.DSH_INSTALL_DIR
    const bases = [
      ...(installed === undefined ? [] : [installed]),
      join(process.resourcesPath ?? '', 'app.asar', 'dsh'),
    ]
    for (const base of bases) {
      try {
        const require = createRequire(join(base, 'package.json'))
        const resolved = require.resolve(`${platformPkg}/bin/${binary}`)
        const executable = process.versions.electron === undefined
          ? resolved
          : resolved.replace(/\.asar(?=[\\/])/u, '.asar.unpacked')
        if (existsSync(executable)) return executable
      } catch {
        // Try the next base.
      }
    }
    // A single-file runtime ships the executable as an `-rg` sidecar.
    const executable = parse(process.execPath)
    const sidecar = process.platform === 'win32'
      ? join(executable.dir, `${executable.name}-rg.exe`)
      : `${process.execPath}-rg`
    if ('pkg' in process && existsSync(sidecar)) return sidecar
    throw new Error(`Packaged ripgrep (${platformPkg}) was not found beside the dsh installation`)
  })
  return rgPathPromise
}

/**
 * Start packaged ripgrep with explicit subprocess settings. `spec.argv` holds
 * only rg arguments; this function prepends the executable and `--no-config`
 * so ambient configuration cannot enable a preprocessor.
 * @param subprocess - the composed subprocess service.
 * @param spec - cwd, rg arguments, stdio, signal and termination grace.
 * @returns the live subprocess handle.
 */
export async function spawnRipgrep(subprocess, spec) {
  const executable = await resolveRgPath()
  return subprocess.spawn({ ...spec, argv: [executable, '--no-config', ...spec.argv] })
}

/**
 * Read UTF-8 stdout records without retaining the complete output. A false
 * callback return terminates the process and suppresses remaining records.
 * @param handle - an owned ripgrep process spawned with piped stdout.
 * @param separator - newline for text output, or NUL for file paths that may contain newlines.
 * @param onLine - synchronous record consumer; false requests early termination.
 * @returns exit facts after stdout and the managed process range settle.
 */
export async function readRipgrepLines(handle, separator, onLine) {
  const stdout = handle.stdout
  if (stdout === undefined) {
    handle.terminate()
    await Promise.allSettled([handle.done, handle.waitForExit()])
    throw new Error('ripgrep requires piped stdout')
  }
  stdout.setEncoding('utf8')
  let stopped = false
  let completed = false
  const reading = (async () => {
    let pending = ''
    for await (const chunk of stdout) {
      if (stopped) continue
      pending += chunk
      let end
      while ((end = pending.indexOf(separator)) !== -1) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 1)
        if (!onLine(line)) {
          stopped = true
          pending = ''
          handle.terminate()
          break
        }
      }
    }
    if (pending.length > 0 && !onLine(pending)) {
      stopped = true
      handle.terminate()
    }
  })()
  try {
    const [, outcome] = await Promise.all([reading, handle.done])
    completed = true
    return { outcome, stopped }
  } finally {
    if (!completed) {
      handle.terminate()
      stdout.destroy()
    }
    await Promise.allSettled([reading, handle.done])
    await handle.waitForExit()
  }
}
