// The plugin's worker. Orca keeps it running while the plugin is enabled (it has a status bar
// item), which the browser sign-in and connect waits need. `activate` only registers handlers;
// nothing calls the Zapier CLI until the panel asks.
import type { OrcaWorkerApi } from 'orca/worker'
import { createCliRunner, openUrl } from './zapier-cli.ts'
import { startZapier, type ZapierService } from './zapier-service.ts'

let service: ZapierService | undefined

export default function activate(orca: OrcaWorkerApi): void {
  service = startZapier(orca, { run: createCliRunner(), openUrl })
}

export function deactivate(): void {
  service?.stop()
  service = undefined
}
