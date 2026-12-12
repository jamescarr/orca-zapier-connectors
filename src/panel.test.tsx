// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { ZapierState } from './protocol'

const connected: ZapierState = {
  phase: 'connected',
  email: 'ada@example.com',
  name: 'Ada Lovelace',
  truncated: false,
  adding: null,
  connections: [
    { id: 'c1', app: 'google-calendar', title: 'Work calendar', expired: false },
    { id: 'c2', app: 'linear', title: 'Linear workspace', expired: true }
  ]
}

test('signs in from the disconnected panel, then lists connections', async () => {
  const asked: string[] = []
  const host = mockHost({
    requests: {
      'zapier.state': (): ZapierState => ({ phase: 'disconnected', detail: null, login: null }),
      'zapier.login': () => {
        asked.push('zapier.login')
        return { started: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Connect Zapier', role: 'button' }))

  await view.press({ text: 'Connect Zapier' })
  assert.deepEqual(asked, ['zapier.login'])

  await view.post('zapier.state', connected)
  const fine = view.find({ type: 'ListItem', label: 'Work calendar' })
  const expired = view.find({ type: 'ListItem', label: 'Linear workspace' })
  assert.ok(fine && expired)
  assert.ok(!/Expired/.test(fine.text))
  assert.match(expired.text, /Expired/)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
