# Zapier Connectors

An Orca plugin that connects your Zapier account once and gives every agent Orca launches your Zapier apps.

- **Panel** (`src/panel.tsx`, the Zapier tab in the right sidebar): sign in to Zapier, see your app connections, find an app and connect it, sign out.
- **MCP server** (`contributes.mcpServers` in `orca-plugin.json`): the official Zapier SDK MCP server, `npx -y @zapier/zapier-sdk-cli@0.98.1 mcp`. Orca offers it to the agents it launches, listed under Settings → MCP servers → From plugins. Agents search for an app's actions and run them through it, the same way they use Orca's built-in connectors.
- **Status bar item**: shows whether Zapier is connected.

Sign-in is the Zapier SDK's own login. Its credentials live in your OS keychain and are shared by every Zapier SDK or CLI process on this computer, so signing out in the panel signs out all of them.

## Requirements

Node.js 20 or newer on your shell `PATH` (the plugin runs the Zapier SDK CLI through `npx`). macOS and Linux hosts only for now. The first check downloads the Zapier SDK CLI and can take a minute.

## How it works

`src/worker.ts` starts `src/zapier-service.ts`, which owns the state and posts it whole to the panel as `zapier.state` (`src/protocol.ts` types both sides). It drives the pinned Zapier SDK CLI (`src/zapier-cli.ts`) with `--json` and keeps the same version as the MCP server so the worker and the agents use one credential store.

Browser sign-in runs the CLI headless, listens on the loopback redirect URI it prints (`src/login-callback.ts`), opens the authorize URL, and hands the callback URL back with `login --callback-url`.

## Develop

```sh
npm install                # typings for `npm run typecheck` (.npmrc keeps node_modules free of symlinks, which `orca plugin inspect` refuses)
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev watch .    # loads this folder into Orca and prints its logs and reloads; Ctrl-C unloads it
```

Orca names the publisher after where the plugin is installed from: the GitHub or GitLab owner of
its repository, or `local` for a folder. See
https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md.

## License

MIT. See [LICENSE](LICENSE).
