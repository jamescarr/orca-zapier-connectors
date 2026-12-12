// The panel <-> worker contract, declared once: src/panel.tsx, src/worker.ts and
// src/zapier-service.ts all read it. The worker owns the state and posts it whole as
// `zapier.state`; requests that start work answer at once and the result arrives as a post
// (a browser sign-in outlasts plugin.request's 120 s cap).
export type ZapierConnection = { id: string; app: string; title: string; expired: boolean }
export type ZapierApp = { key: string; title: string; description: string | null }

export type ZapierState =
  | { phase: 'checking' }
  | { phase: 'unavailable'; message: string }
  | {
      phase: 'disconnected'
      detail: string | null
      login: null | { status: 'waiting' } | { status: 'error'; message: string }
    }
  | {
      phase: 'connected'
      email: string
      name: string
      connections: ZapierConnection[]
      truncated: boolean
      adding:
        | null
        | { app: string; status: 'waiting' }
        | { app: string; status: 'error'; message: string }
    }

declare module 'orca' {
  interface PluginRequests {
    /** The current state; the first call starts the first check. */
    'zapier.state': { output: ZapierState }
    /** Re-reads the account and its connections. */
    'zapier.refresh': { output: { started: boolean } }
    /** Starts the browser sign-in. */
    'zapier.login': { output: { started: boolean } }
    /** Signs the Zapier SDK out on this computer. */
    'zapier.logout': { output: { started: boolean } }
    /** Searches Zapier's app directory. */
    'zapier.apps.search': { input: { query: string }; output: { apps: ZapierApp[] } }
    /** Opens Zapier in the browser to connect an app. */
    'zapier.connections.add': { input: { app: string }; output: { started: boolean } }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever the state changes. */
    'zapier.state': ZapierState
  }
}
