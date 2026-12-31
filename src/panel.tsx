// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Callout,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Link,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { ZapierApp, ZapierState } from './protocol'

/** What the worker last reported; null until it answers. */
const state = atom<ZapierState | null>(null)
const query = atom('')
const apps = atom<ZapierApp[] | null>(null)
const searching = atom(false)
const searchError = atom<string | null>(null)
const confirmingLogout = atom(false)

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('zapier.state', (next) => set(state, next)))
  plugin.request('zapier.state').then(
    (answer) => set(state, answer),
    (error: Error) => set(state, { phase: 'unavailable', message: error.message })
  )
}

/** Fire-and-forget: the worker answers at once and posts the outcome as a state. */
function ask(name: 'zapier.refresh' | 'zapier.login' | 'zapier.logout'): void {
  plugin.request(name).catch((error: Error) => {
    set(state, { phase: 'unavailable', message: error.message })
  })
}

async function search(text: string): Promise<void> {
  set(searching, true)
  set(searchError, null)
  try {
    const answer = await plugin.request(
      'zapier.apps.search',
      { query: text },
      { timeoutMs: 120000 }
    )
    set(apps, answer.apps)
  } catch (error) {
    set(searchError, (error as Error).message)
  } finally {
    set(searching, false)
  }
}

function connect(app: string): void {
  plugin.request('zapier.connections.add', { app }).catch((error: Error) => {
    set(searchError, error.message)
  })
}

function logout(): void {
  ask('zapier.logout')
  set(confirmingLogout, false)
}

function Checking() {
  return (
    <Stack gap="sm">
      <Spinner label="Checking Zapier…" />
      <Text muted size="xs">
        The first check downloads the Zapier SDK and can take a minute.
      </Text>
    </Stack>
  )
}

function Unavailable(props: { message: string }) {
  return (
    <Stack gap="sm">
      <Callout tone="danger" icon="error" title="Zapier SDK unavailable">
        {props.message}
      </Callout>
      <Button icon="refresh" onPress={() => ask('zapier.refresh')}>
        Retry
      </Button>
    </Stack>
  )
}

function Disconnected(props: { state: Extract<ZapierState, { phase: 'disconnected' }> }) {
  const { login, detail } = props.state
  const waiting = login?.status === 'waiting'
  return (
    <Stack gap="md">
      <EmptyState
        icon="zap"
        title="Connect Zapier"
        description="Sign in once. Every Orca agent then gets your Zapier apps through the zapier MCP server."
      >
        <Button
          variant="solid"
          tone="accent"
          icon="link"
          disabled={waiting}
          onPress={() => ask('zapier.login')}
        >
          Connect Zapier
        </Button>
      </EmptyState>
      {waiting ? (
        <Callout tone="accent" title="Finish in your browser">
          <Stack gap="sm">
            <Spinner label="Waiting for Zapier sign-in" />
            <Button variant="ghost" onPress={() => ask('zapier.login')}>
              Open the sign-in page again
            </Button>
          </Stack>
        </Callout>
      ) : null}
      {login?.status === 'error' ? (
        <Callout tone="danger" title="Sign-in failed">
          {login.message}
        </Callout>
      ) : null}
      {detail ? (
        <Text muted size="xs">
          {detail}
        </Text>
      ) : null}
    </Stack>
  )
}

function Connected(props: { state: Extract<ZapierState, { phase: 'connected' }> }) {
  const { name, email, connections, truncated, adding } = props.state
  const found = read(apps)
  const addingWaiting = adding?.status === 'waiting'
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between">
          <Heading>Zapier</Heading>
          <Badge tone="success">Connected</Badge>
        </Row>
        <Text muted size="xs">
          {name} · {email}
        </Text>
        <Text muted size="xs">
          Agents reach these apps through the zapier MCP server: Settings → MCP servers → From
          plugins.
        </Text>
      </Stack>

      <Row justify="between">
        <Heading level={2}>Connections</Heading>
        <IconButton icon="refresh" label="Refresh connections" onPress={() => ask('zapier.refresh')} />
      </Row>
      {connections.length === 0 ? (
        <EmptyState title="No app connections yet" description="Find an app below to connect it." />
      ) : (
        <List label="Zapier connections">
          {connections.map((c) => (
            <ListItem key={c.id} title={c.title} description={c.app}>
              {c.expired ? (
                <Row gap="xs">
                  <Badge tone="danger">Expired</Badge>
                  <Link href="https://zapier.com/app/assets/connections">Reconnect</Link>
                </Row>
              ) : null}
            </ListItem>
          ))}
        </List>
      )}
      {truncated ? (
        <Text muted size="xs">
          Showing the first 200 connections.
        </Text>
      ) : null}

      <Heading level={2}>Add a connection</Heading>
      <Input
        label="Find an app"
        type="search"
        placeholder="Slack, Gmail, Notion…"
        value={read(query)}
        onChange={(value) => set(query, value)}
        onSubmit={(value) => void search(value)}
      />
      {read(searching) ? <Spinner label="Searching apps" /> : null}
      {read(searchError) ? <Text tone="danger">{read(searchError)}</Text> : null}
      {found && found.length === 0 && !read(searching) ? <Text muted>No apps match.</Text> : null}
      {found && found.length > 0 ? (
        <List label="Apps">
          {found.map((a) => (
            <ListItem key={a.key} title={a.title} description={a.description ?? a.key}>
              <Button
                size="sm"
                variant="outline"
                disabled={addingWaiting}
                onPress={() => connect(a.key)}
              >
                Connect
              </Button>
            </ListItem>
          ))}
        </List>
      ) : null}
      {adding?.status === 'waiting' ? (
        <Callout tone="accent" title={`Connecting ${adding.app}`}>
          Finish in your browser. This list updates when Zapier confirms.
        </Callout>
      ) : null}
      {adding?.status === 'error' ? (
        <Callout tone="danger" title={`Could not connect ${adding.app}`}>
          {adding.message}
        </Callout>
      ) : null}

      <Separator />
      <Button variant="ghost" tone="danger" onPress={() => set(confirmingLogout, true)}>
        Disconnect Zapier
      </Button>
      {read(confirmingLogout) ? (
        <Callout tone="warning" title="Disconnect Zapier?">
          <Stack gap="sm">
            <Text>
              This signs the Zapier SDK out on this computer, for agents and every other tool that
              uses it.
            </Text>
            <Row gap="xs">
              <Button tone="danger" onPress={logout}>
                Disconnect
              </Button>
              <Button variant="ghost" onPress={() => set(confirmingLogout, false)}>
                Cancel
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const current = read(state)
  if (current === null || current.phase === 'checking') return <Checking />
  return (
    <Stack gap="md">
      {current.phase === 'unavailable' ? <Unavailable message={current.message} /> : null}
      {current.phase === 'disconnected' ? <Disconnected state={current} /> : null}
      {current.phase === 'connected' ? <Connected state={current} /> : null}
    </Stack>
  )
}
