// Runs the Zapier service inside Orca's worker harness with a fake Zapier CLI.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { assert, mountWorker, test } from 'orca/testing'
import type { ZapierState } from './protocol.ts'
import { CLI_PACKAGE, CliUnavailableError, type CliResult, type CliRunner } from './zapier-cli.ts'
import { startZapier, type ZapierService } from './zapier-service.ts'

type Handler = (args: readonly string[]) => CliResult | Promise<CliResult>

const ok = (data: unknown): CliResult => ({
  code: 0,
  stdout: JSON.stringify({ data, errors: [] }),
  stderr: ''
})
const fail = (stderr: string): CliResult => ({ code: 1, stdout: '', stderr })

const profile = { email: 'ada@example.com', full_name: 'Ada Lovelace' }

/** Mounts the worker over a fake CLI that answers by the first argument. */
async function boot(handlers: Record<string, Handler>, openUrl = async (_url: string) => {}) {
  const calls: string[][] = []
  const run: CliRunner = async (args) => {
    calls.push([...args])
    const handler = handlers[args[0]]
    if (!handler) throw new Error(`unexpected CLI call: ${args.join(' ')}`)
    return handler(args)
  }
  let service: ZapierService | undefined
  const worker = await mountWorker({
    default: (orca) => {
      service = startZapier(orca, { run, openUrl })
    },
    deactivate: () => service?.stop()
  })
  const settle = async (): Promise<ZapierState> => {
    await service!.idle()
    const posted = worker.posts.filter((post) => post.event === 'zapier.state')
    return posted[posted.length - 1].payload as ZapierState
  }
  return { worker, calls, settle }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise((resolve) => server.close(resolve))
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

test('lists connections sorted by app and flags the expired one', async () => {
  const { worker, settle } = await boot({
    'get-profile': () => ok(profile),
    'list-connections': () =>
      ok([
        { id: 'b', slug: 'slack', title: 'Team Slack', is_expired: 'false' },
        { id: 'a', slug: 'linear', title: 'Linear', is_expired: 'true' }
      ])
  })
  assert.deepEqual(await worker.request('zapier.state'), { phase: 'checking' })

  const state = await settle()
  assert.deepEqual(state, {
    phase: 'connected',
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    connections: [
      { id: 'a', app: 'linear', title: 'Linear', expired: true },
      { id: 'b', app: 'slack', title: 'Team Slack', expired: false }
    ],
    truncated: false,
    adding: null
  })
  const bar = worker.host.callsOf('statusBar.update')
  assert.deepEqual(bar[bar.length - 1], {
    id: 'zapier',
    tone: 'success',
    tooltip: 'Zapier: ada@example.com · 2 connections'
  })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('reports a signed-out SDK as disconnected with its reason', async () => {
  const { worker, settle } = await boot({ 'get-profile': () => fail('Not logged in') })
  await worker.request('zapier.state')
  assert.deepEqual(await settle(), { phase: 'disconnected', detail: 'Not logged in', login: null })
  await worker.deactivate()
})

test('reports an unrunnable CLI as unavailable', async () => {
  const { worker, settle } = await boot({
    'get-profile': () => {
      throw new CliUnavailableError('x')
    }
  })
  await worker.request('zapier.state')
  assert.deepEqual(await settle(), { phase: 'unavailable', message: 'x' })
  await worker.deactivate()
})

test('signs in through the loopback callback and hands the URL to the CLI', async () => {
  const port = await freePort()
  const authorize =
    'https://zapier.com/oauth/authorize/?response_type=code&redirect_uri=' +
    encodeURIComponent(`http://localhost:${port}/oauth`) +
    '&state=s1'
  let signedIn = false
  let page: Promise<Response> | undefined
  const { worker, calls, settle } = await boot(
    {
      login: (args) => {
        if (args.includes('--callback-url')) {
          signedIn = true
          return { code: 0, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: `Open this link:\n${authorize}\n`, stderr: '' }
      },
      'get-profile': () => (signedIn ? ok(profile) : fail('Not logged in')),
      'list-connections': () => ok([])
    },
    async (url) => {
      assert.equal(url, authorize)
      page = fetch(`http://127.0.0.1:${port}/oauth?code=c1&state=s1`)
    }
  )

  assert.deepEqual(await worker.request('zapier.login'), { started: true })
  const state = await settle()

  assert.deepEqual(calls.find((args) => args.includes('--callback-url')), [
    'login',
    '--callback-url',
    `http://localhost:${port}/oauth?code=c1&state=s1`
  ])
  assert.equal(state.phase, 'connected')
  const html = await (await page!).text()
  assert.match(html, /Zapier is connected to Orca/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a sign-in whose CLI cannot start ends in a login error, not an endless wait', async () => {
  const { worker, settle } = await boot({
    login: () => {
      throw new CliUnavailableError('npm error network down')
    }
  })
  await worker.request('zapier.login')
  assert.deepEqual(await settle(), {
    phase: 'disconnected',
    detail: null,
    login: { status: 'error', message: 'npm error network down' }
  })
  await worker.deactivate()
})

test('a CLI failure while finishing sign-in reaches both the browser tab and the panel', async () => {
  const port = await freePort()
  const authorize =
    'https://zapier.com/oauth/authorize/?response_type=code&redirect_uri=' +
    encodeURIComponent(`http://localhost:${port}/oauth`) +
    '&state=s1'
  let page: Promise<Response> | undefined
  const { worker, settle } = await boot(
    {
      login: (args) => {
        if (args.includes('--callback-url')) throw new CliUnavailableError('Zapier SDK did not answer within 120s.')
        return { code: 0, stdout: `${authorize}\n`, stderr: '' }
      }
    },
    async () => {
      page = fetch(`http://127.0.0.1:${port}/oauth?code=c1&state=s1`)
    }
  )
  await worker.request('zapier.login')
  assert.deepEqual(await settle(), {
    phase: 'disconnected',
    detail: null,
    login: { status: 'error', message: 'Zapier SDK did not answer within 120s.' }
  })
  const html = await (await page!).text()
  assert.match(html, /Zapier sign-in failed/)
  assert.match(html, /did not answer within 120s/)
  await worker.deactivate()
})

test('refuses an app key that would parse as a CLI flag, without calling the CLI', async () => {
  const { worker, calls, settle } = await boot({
    'get-profile': () => ok(profile),
    'list-connections': () => ok([])
  })
  await worker.request('zapier.state')
  await settle()
  const before = calls.length

  await assert.rejects(
    worker.request('zapier.connections.add', { app: '--help' }),
    (error) => error instanceof Error && 'code' in error && error.code === 'invalid_params'
  )
  assert.equal(calls.length, before)
  await worker.deactivate()
})

test('the MCP server the manifest contributes runs the same CLI the worker drives', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.contributes.mcpServers[0].args, ['-y', CLI_PACKAGE, 'mcp'])
})
