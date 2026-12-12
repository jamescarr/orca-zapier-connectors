// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. `requests` stubs the worker's answer, so each scenario is one state of the account.
import { defineCheck } from 'orca/testing'
import type { ZapierState } from './protocol'

const connected: ZapierState = {
  phase: 'connected',
  email: 'ada@example.com',
  name: 'Ada Lovelace',
  truncated: false,
  adding: null,
  connections: [
    { id: 'c1', app: 'google-calendar', title: 'ada@example.com', expired: false },
    { id: 'c2', app: 'linear', title: 'Ada Lovelace (ada@example.com)', expired: true }
  ]
}

export default defineCheck({
  checking: { requests: { 'zapier.state': (): ZapierState => ({ phase: 'checking' }) } },
  unavailable: {
    requests: {
      'zapier.state': (): ZapierState => ({
        phase: 'unavailable',
        message: 'Node.js (npx) was not found. Install Node.js 20 or newer, then press Retry.'
      })
    }
  },
  disconnected: {
    requests: {
      'zapier.state': (): ZapierState => ({ phase: 'disconnected', detail: null, login: null })
    }
  },
  connected: { requests: { 'zapier.state': (): ZapierState => connected } }
})
