# Native extensions

Luma Desktop and Cloud discover extensions independently from the runner profile on
the machine executing the chat. There is no installation or credential sync between
hosts. Desktop uses the Mac's `CODEX_HOME` (normally `~/.codex`) and
`CLAUDE_CONFIG_DIR` (normally `~/.claude`). Existing sessions from Luma's older
private Codex profile are preserved during the Desktop upgrade.

Open **Extensions**, or enter `/extensions`, `/skills`, `/plugins`, or `/apps`.
Codex uses `$` for skills/apps; Claude uses `/skill` and `/plugin:skill` for native
commands. `@` remains a picker alias and `@@` still selects Luma agents. An explicit
`/luma:help` (and other `/luma:` commands) distinguishes Luma commands from Claude's
native commands when names overlap.

The catalog refreshes on runner/folder changes, window focus, and every minute while
visible. Refresh forces a native rescan. Disabled installations and unavailable app
connections are shown in the manager but cannot be attached to a turn. Skill folders
can be installed from a path on the current host, preserving supporting files; an
existing installation is never overwritten. Plugins are managed through the native
CLI and runner configuration APIs. Running turns retain their captured settings;
extension changes apply to subsequent turns.

## Runtime

- `extensions.ts` discovers Codex skills through App Server and installed plugins
  through `codex plugin list --json`. Enabled, installed remote plugins contribute
  only their exact cached version's declared skill roots. It obtains committed app
  availability from `app/installed`, enriches it with the app directory, and reads
  MCP status separately. It does not infer an installation from an arbitrary cache
  directory or assume a configured server is connected.
- Claude's SDK stream initialization supplies the actual command catalog; its
  `mcp_status` control request supplies live connection status. Plugin management
  uses `claude plugin`. Discovery never sends a user prompt or starts inference;
  Claude discovery disables hooks.
- `codex-app-run.ts` sends structured skill/mention/image inputs through App Server,
  resumes existing thread IDs, and maps native events to Luma's existing timeline.
- Claude runs use the SDK stream protocol. Native command text stays at the start
  of the prompt even when Luma adds project or planning context.
- `native-requests.ts` routes tool permissions, questions, and app elicitation to
  authenticated UI dialogs. Pending requests disappear when a run ends or stops.
- Catalog caches contain metadata, never credentials. Desktop filesystem policies
  permit installed skill resources without granting general access to the home
  directory. Cloud uses its own filesystem, accounts, and native configuration.

Provider/account policy still controls which apps and tools are callable. An
installation cannot bypass required account authorization or make a desktop-only
tool run on a cloud host. Use the runner's account settings for account-managed
connections. Direct MCP OAuth uses the native CLI's callback configuration; remote
hosts need a reachable callback/ingress configuration for those connections.

## Verification

```sh
npm run test:extensions
npm run test:model-catalog
npm run test -w @luma/desktop
npm run typecheck
```

For release QA, exercise native skills and chat resume with each installed runner,
an isolated plugin installation lifecycle, and the Extensions dialog/picker at
desktop and mobile sizes. Build the Desktop package and stage Cloud changes against
its deployed source before replacing either running app. Wait for active user chats
before restarting.
