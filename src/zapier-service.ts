// The Zapier state machine behind the panel. It drives the Zapier SDK CLI (through `deps.run`),
// owns the state, and posts the whole state to every panel on each change.
import type { OrcaWorkerApi } from 'orca/worker'
import type { ZapierApp, ZapierConnection, ZapierState } from './protocol.ts'
import { CLI_PACKAGE, lastLine, type CliResult, type CliRunner } from './zapier-cli.ts'
import { listenForLoginCallback, type LoginCallback } from './login-callback.ts'

export type ZapierDeps = { run: CliRunner; openUrl: (url: string) => Promise<void> }
export type ZapierService = {
  /** Resolves once every background flow (refresh, sign-in, connect) has finished. */
  idle(): Promise<void>
  stop(): void
}

const CONNECTION_LIMIT = 200
const SIGN_IN_TIMEOUT_MS = 300_000
const CONNECT_TIMEOUT_MS = 300_000
const APP_KEY = /^[A-Za-z0-9][A-Za-z0-9_.@-]*$/

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
type Login = Extract<ZapierState, { phase: 'disconnected' }>['login']
type Adding = Extract<ZapierState, { phase: 'connected' }>['adding']
type Row = Record<string, unknown>

function asRow(value: unknown): Row | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Row)
    : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** The `data` of the CLI's `--json` answer, or undefined when stdout is not that. */
function dataOf(stdout: string): unknown {
  try {
    return asRow(JSON.parse(stdout))?.data
  } catch {
    return undefined
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function statusBarFor(state: ZapierState): { tone: Tone; tooltip: string } {
  switch (state.phase) {
    case 'connected':
      return {
        tone: 'success',
        tooltip: `Zapier: ${state.email} · ${state.connections.length} connections`
      }
    case 'disconnected':
      return { tone: 'warning', tooltip: 'Zapier: not connected' }
    case 'unavailable':
      return { tone: 'danger', tooltip: 'Zapier: SDK unavailable' }
    case 'checking':
      return { tone: 'neutral', tooltip: 'Zapier: checking…' }
  }
}

function toConnection(raw: unknown): ZapierConnection {
  const row = asRow(raw) ?? {}
  return {
    id: String(row.id),
    app: text(row.slug) ?? text(row.app_key) ?? 'unknown',
    title: text(row.title) ?? text(row.identifier) ?? '(untitled)',
    // The API answers the strings "true" / "false".
    expired: row.is_expired === true || String(row.is_expired) === 'true'
  }
}

function toApp(raw: unknown): ZapierApp {
  const row = asRow(raw) ?? {}
  const key = text(row.slug) ?? text(row.key) ?? 'unknown'
  return { key, title: text(row.title) ?? key, description: text(row.description) }
}

export function startZapier(orca: OrcaWorkerApi, deps: ZapierDeps): ZapierService {
  const lifetime = new AbortController()
  const signal = lifetime.signal
  const flows = new Set<Promise<unknown>>()
  let state: ZapierState | null = null
  let refreshing: Promise<void> | null = null
  let refreshAgain = false
  let loginListener: LoginCallback | null = null
  let loginRun = 0

  const run = (args: readonly string[], timeoutMs: number) => deps.run(args, { timeoutMs, signal })
  const log = (message: string): void => orca.log(`zapier: ${message}`)

  /** Runs `flow` in the background; its failure is logged, never thrown. */
  function track(flow: Promise<unknown>): void {
    const tracked: Promise<unknown> = flow
      .catch((error) => {
        if (!isAbort(error)) log(messageOf(error))
      })
      .finally(() => flows.delete(tracked))
    flows.add(tracked)
  }

  function publish(next: ZapierState): void {
    if (signal.aborted) return
    state = next
    orca.panels.post('zapier.state', next)
    orca.host
      .call('statusBar.update', { id: 'zapier', ...statusBarFor(next) })
      .catch((error) => log(`status bar: ${messageOf(error)}`))
  }

  function closeLoginListener(): void {
    loginListener?.close()
    loginListener = null
  }

  /** Sets the sign-in progress on the disconnected state, keeping its detail. */
  function setLogin(login: Login): void {
    publish({
      phase: 'disconnected',
      detail: state?.phase === 'disconnected' ? state.detail : null,
      login
    })
  }

  async function refreshOnce(): Promise<void> {
    if (state === null || state.phase === 'unavailable') publish({ phase: 'checking' })

    let profile: Row | null
    let profileStderr: string
    try {
      const result = await run(['get-profile', '--json'], 120_000)
      profile = result.code === 0 ? asRow(dataOf(result.stdout)) : null
      profileStderr = result.stderr
    } catch (error) {
      if (signal.aborted) return
      return publish({ phase: 'unavailable', message: messageOf(error) })
    }
    const email = profile && text(profile.email)
    if (!profile || !email) {
      const waiting = state?.phase === 'disconnected' && state.login?.status === 'waiting'
      return publish({
        phase: 'disconnected',
        detail: lastLine(profileStderr) || null,
        login: waiting ? { status: 'waiting' } : null
      })
    }

    let rows: unknown[]
    try {
      const result = await run(
        [
          'list-connections',
          '--owner',
          'me',
          '--status',
          'all',
          '--max-items',
          String(CONNECTION_LIMIT),
          '--json'
        ],
        120_000
      )
      const data = result.code === 0 ? dataOf(result.stdout) : undefined
      if (!Array.isArray(data)) {
        const reason = lastLine(result.stderr) || 'Zapier did not return the connection list.'
        return publish({ phase: 'unavailable', message: reason })
      }
      rows = data
    } catch (error) {
      if (signal.aborted) return
      return publish({ phase: 'unavailable', message: messageOf(error) })
    }

    const connections = rows
      .map(toConnection)
      .sort((a, b) => a.app.localeCompare(b.app) || a.title.localeCompare(b.title))
    publish({
      phase: 'connected',
      email,
      name: text(profile.full_name) ?? email,
      connections,
      truncated: rows.length === CONNECTION_LIMIT,
      adding: state?.phase === 'connected' ? state.adding : null
    })
  }

  /** Single-flight: a call made while one runs waits for it, then reads once more. */
  function refresh(): Promise<void> {
    if (refreshing) {
      refreshAgain = true
      return refreshing
    }
    refreshing = (async () => {
      do {
        refreshAgain = false
        await refreshOnce()
      } while (refreshAgain && !signal.aborted)
    })().finally(() => {
      refreshing = null
    })
    return refreshing
  }

  async function signIn(): Promise<void> {
    const mine = ++loginRun
    const current = (): boolean => mine === loginRun && !signal.aborted
    const fail = (message: string): void => {
      if (current()) setLogin({ status: 'error', message })
    }

    closeLoginListener()
    setLogin({ status: 'waiting' })

    let started: CliResult
    try {
      started = await run(['login', '--non-interactive', '--headless', '--timeout', '300'], 120_000)
    } catch (error) {
      return fail(messageOf(error))
    }
    if (!current()) return
    if (started.code !== 0) {
      // "Already logged in as …" lands here: reading the account settles it.
      await refresh()
      if (current() && state?.phase !== 'connected') {
        fail(lastLine(started.stderr) || 'Sign-in could not start.')
      }
      return
    }

    const authUrl = started.stdout.split(/\s+/).find((token) => token.startsWith('https://'))
    const redirect = loopbackRedirect(authUrl)
    if (!authUrl || !redirect) {
      return fail(
        `Could not start the browser sign-in. Run "npx -y ${CLI_PACKAGE} login" in a terminal, then press Refresh.`
      )
    }

    let callback: LoginCallback
    try {
      callback = await listenForLoginCallback(redirect, { timeoutMs: SIGN_IN_TIMEOUT_MS })
    } catch (error) {
      return fail(messageOf(error))
    }
    if (!current()) return callback.close()
    loginListener = callback
    // Once the browser tab has its answer, `respond` closes the listener after flushing it.
    let responded = false
    const answer = (result: { ok: boolean; message: string }): void => {
      responded = true
      callback.respond(result)
    }
    try {
      try {
        await deps.openUrl(authUrl)
      } catch {
        callback.close()
        return fail(`Open this link to sign in: ${authUrl}`)
      }

      let callbackUrl: string
      try {
        callbackUrl = await callback.url
      } catch (error) {
        return isAbort(error) ? undefined : fail(messageOf(error))
      }

      let finished: CliResult
      try {
        finished = await run(['login', '--callback-url', callbackUrl], 120_000)
      } catch (error) {
        if (!current()) return
        const message = messageOf(error)
        answer({ ok: false, message })
        return fail(message)
      }
      if (!current()) return
      if (finished.code === 0) {
        answer({ ok: true, message: 'Every Orca agent can now use your Zapier apps.' })
        await refresh()
      } else {
        const message = lastLine(finished.stderr) || 'Zapier did not accept the sign-in.'
        answer({ ok: false, message })
        fail(message)
      }
    } finally {
      if (!responded) callback.close()
      if (loginListener === callback) loginListener = null
    }
  }

  async function connectApp(app: string): Promise<void> {
    const report = (adding: Adding): void => {
      if (state?.phase === 'connected') publish({ ...state, adding })
    }
    try {
      const result = await run(
        [
          'create-connection',
          app,
          '--browser',
          'always',
          '--timeout-seconds',
          '300',
          '--json'
        ],
        CONNECT_TIMEOUT_MS + 30_000
      )
      if (result.code === 0) {
        report(null)
        await refresh()
      } else {
        report({
          app,
          status: 'error',
          message: lastLine(result.stderr) || 'Zapier did not confirm the connection.'
        })
      }
    } catch (error) {
      if (signal.aborted) return
      report({ app, status: 'error', message: messageOf(error) })
    }
  }

  async function logOut(): Promise<void> {
    try {
      await run(['logout'], 60_000)
    } catch (error) {
      if (signal.aborted) return
      log(`logout: ${messageOf(error)}`)
    }
    await refresh()
  }

  orca.panels.handle('zapier.state', (): ZapierState => {
    if (state === null) track(refresh())
    return state ?? { phase: 'checking' }
  })

  orca.panels.handle('zapier.refresh', () => {
    track(refresh())
    return { started: true }
  })

  orca.panels.handle('zapier.login', () => {
    track(signIn())
    return { started: true }
  })

  orca.panels.handle('zapier.logout', () => {
    closeLoginListener()
    loginRun++
    publish({ phase: 'checking' })
    track(logOut())
    return { started: true }
  })

  orca.panels.handle('zapier.apps.search', async ({ query }) => {
    const search = query.trim()
    if (search === '') return { apps: [] }
    let result
    try {
      result = await run(['list-apps', `--search=${search}`, '--max-items', '20', '--json'], 60_000)
    } catch (error) {
      throw new Error(messageOf(error))
    }
    const data = result.code === 0 ? dataOf(result.stdout) : undefined
    if (!Array.isArray(data)) {
      throw new Error(lastLine(result.stderr) || 'Zapier did not return an app list.')
    }
    return { apps: data.map(toApp) }
  })

  orca.panels.handle('zapier.connections.add', ({ app }) => {
    if (typeof app !== 'string' || !APP_KEY.test(app)) {
      throw Object.assign(new Error('Unknown app key.'), { code: 'invalid_params' })
    }
    if (state?.phase !== 'connected' || state.adding?.status === 'waiting') {
      return { started: false }
    }
    publish({ ...state, adding: { app, status: 'waiting' } })
    track(connectApp(app))
    return { started: true }
  })

  return {
    async idle() {
      while (flows.size > 0) await Promise.allSettled([...flows])
    },
    stop() {
      lifetime.abort()
      closeLoginListener()
    }
  }
}

/** The loopback `redirect_uri` of Zapier's authorize URL, or null when it is not one. */
function loopbackRedirect(authUrl: string | undefined): string | null {
  if (!authUrl) return null
  try {
    const redirect = new URL(authUrl).searchParams.get('redirect_uri')
    if (!redirect) return null
    const parsed = new URL(redirect)
    const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    return parsed.protocol === 'http:' && loopback && parsed.port !== '' ? redirect : null
  } catch {
    return null
  }
}
