// Runs the pinned Zapier SDK CLI through npx. Orca's own process has a bare PATH
// (/usr/bin:/bin:...), so the user's shell PATH is resolved once and passed along.
import { execFile } from 'node:child_process'
import { userInfo } from 'node:os'

/** Same package and version the manifest's MCP server launches: one CLI, one credential store. */
export const CLI_PACKAGE = '@zapier/zapier-sdk-cli@0.98.1'

export type CliResult = { code: number; stdout: string; stderr: string }
export type CliRunner = (
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal }
) => Promise<CliResult>

/** The CLI cannot run at all (no Node, no network for npm, timeout), as opposed to exiting non-zero. */
export class CliUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliUnavailableError'
  }
}

const MAX_BUFFER = 16 * 1024 * 1024
const PATH_MARKER_BEGIN = '__OZ_BEGIN__'
const PATH_MARKER_END = '__OZ_END__'

let pathPromise: Promise<string> | undefined

function fallbackPath(): string {
  return [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':')
}

function loadUserPath(): Promise<string> {
  const shell = process.env.SHELL || userInfo().shell || '/bin/sh'
  return new Promise((resolve) => {
    execFile(
      shell,
      ['-ilc', `echo ${PATH_MARKER_BEGIN}; command env; echo ${PATH_MARKER_END}`],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(fallbackPath())
        const text = String(stdout)
        const begin = text.indexOf(PATH_MARKER_BEGIN)
        const end = text.indexOf(PATH_MARKER_END, begin)
        if (begin < 0 || end < 0) return resolve(fallbackPath())
        const match = /^PATH=(.*)$/m.exec(text.slice(begin, end))
        resolve(match?.[1] ? match[1] : fallbackPath())
      }
    )
  })
}

function userPath(): Promise<string> {
  pathPromise ??= loadUserPath()
  return pathPromise
}

type ExecError = Error & { code?: string | number | null; killed?: boolean }

/** Last non-empty trimmed line of `text`, '' if none, cut to 500 characters. */
export function lastLine(text: string): string {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line) return line.length > 500 ? line.slice(0, 500) : line
  }
  return ''
}

export function createCliRunner(): CliRunner {
  return async (args, { timeoutMs, signal }) => {
    if (process.platform === 'win32') {
      throw new CliUnavailableError('Zapier Connectors supports macOS and Linux hosts for now.')
    }
    signal?.throwIfAborted()
    const PATH = await userPath()
    signal?.throwIfAborted()
    return new Promise<CliResult>((resolve, reject) => {
      execFile(
        'npx',
        ['-y', CLI_PACKAGE, ...args],
        {
          env: { ...process.env, PATH },
          timeout: timeoutMs,
          signal,
          maxBuffer: MAX_BUFFER,
          windowsHide: true
        },
        (error, stdout, stderr) => {
          const out = String(stdout)
          const err = String(stderr)
          if (!error) return resolve({ code: 0, stdout: out, stderr: err })
          const failure = error as ExecError
          if (failure.name === 'AbortError' || failure.code === 'ABORT_ERR') return reject(error)
          if (failure.code === 'ENOENT') {
            return reject(
              new CliUnavailableError(
                'Node.js (npx) was not found. Install Node.js 20 or newer, then press Retry.'
              )
            )
          }
          if (failure.killed) {
            return reject(
              new CliUnavailableError(
                `Zapier SDK did not answer within ${Math.round(timeoutMs / 1000)}s.`
              )
            )
          }
          if (typeof failure.code === 'number') {
            if (/npm error|npm ERR!/.test(err)) {
              return reject(new CliUnavailableError(lastLine(err)))
            }
            return resolve({ code: failure.code, stdout: out, stderr: err })
          }
          reject(error)
        }
      )
    })
  }
}

/** Opens `url` in the user's default browser. */
export function openUrl(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
    execFile(opener, [url], { windowsHide: true }, (error) => (error ? reject(error) : resolve()))
  })
}
