# Native extensions QA — December 1, 2026

Implementation and release builds passed validation. Desktop 0.3.5 is installed and
reopened, with its previous local chat preserved in the native profile. Cloud is deployed on Reza’s pod and verified through authenticated production
metadata checks and the public site. Both restarts waited for active chats to finish.

## Environments

- Local web: http://localhost:15175, desktop 1365 × 900 and mobile 390 × 844.
- Cloud staging: Reza's pod, isolated server/data directory and staged source tree;
  browser validation through http://localhost:15176 at the same sizes.
- Packaged macOS: signed Luma Desktop 0.3.5, `luma://local/`, isolated app data;
  actual native user profiles `~/.codex` and `~/.claude`.
- Browser plugin not available. Used Playwright with installed Google Chrome and
  Playwright Electron for the native package.

## Checks

| Check | Result |
|---|---|
| Extension transport/catalog/input tests | 10 passed |
| Existing Codex lifecycle/model-catalog tests | 12 passed |
| Desktop regression/sandbox tests | 18 passed |
| All workspace TypeScript checks | Passed |
| Local and Cloud production builds | Passed |
| Signed macOS bundle verification | Passed |
| Actual Codex skill invocation, local and Cloud | Required marker returned |
| Actual Claude skill invocation, local and Cloud | Required marker returned |
| Codex chat resume, local and Cloud | Same thread resumed successfully |
| Isolated native plugin marketplace/install/disable/enable/remove | Passed |
| Real Claude AskUserQuestion → Luma answer → continued completion | Passed |
| GitHub app invocation | `codex_apps.github.get_repo` completed successfully |
| Page identity, meaningful rendering, framework overlays | Passed |
| Browser page errors and mobile horizontal overflow | None |
| Extensions tabs, installed catalog, `$` picker and selected chip | Passed locally and on Cloud staging |
| Packaged Desktop native-profile discovery | Passed: Codex 114 skills / 38 plugins / 43 app and MCP entries; Claude 32 commands / 2 plugins / 4 MCP entries |

Catalog counts vary by workspace, installed runner version, account, and live
connection state. Cloud and Desktop are queried separately; no installation or
credential sharing was implemented.

## Interaction evidence

Opened Extensions, switched between Plugins and Apps, verified real installed rows,
closed the manager, typed a `$` skill query, selected the matching skill, and
verified its selected chip. Reopened the manager at mobile size and checked for
horizontal overflow. The packaged Electron test separately verified both native
profiles and plugin discovery under the Desktop filesystem policy.

## Remaining external constraints

The Hugging Face app advertised `model_search` but its upstream service returned
`Tool model_search not found`. Luma routed and displayed the failed tool call;
this is a provider catalog mismatch. The independent GitHub app lookup completed
successfully. Provider authorization, managed account policy, desktop-only tools,
and remote MCP OAuth callback configuration remain native provider requirements.

## Screenshots

![Native Desktop Extensions](/Users/applestation/Project/archive/luma-assistant/test-results/extensions-20261201/native-desktop.png)

![Cloud desktop](/Users/applestation/Project/archive/luma-assistant/test-results/extensions-20261201/cloud-desktop.png)

![Cloud mobile](/Users/applestation/Project/archive/luma-assistant/test-results/extensions-20261201/cloud-mobile.png)

![Native Claude question](/Users/applestation/Project/archive/luma-assistant/test-results/extensions-20261201/native-question.png)
