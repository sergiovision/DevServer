# Feature catalogue

One row per catalogued behaviour. Every test that proves a row carries a
`// Feature: F-…` (TypeScript) or `# Feature: F-…` (Python) tag on the line
above it. `node scripts/feature-coverage.mjs` reports rows without tests and
test citations without rows; CI runs it non-blocking.

Layer: `web-lib` (pure web module), `web-api` (route handler), `web-ui`
(component), `worker`, `db`, `docs`, `ci`. Rows in the `ui`, `docs`, `ci` and
`db` layers are not expected to have unit tests. `web-ui` rows are reported as
uncovered until a DOM test harness exists — their logic lives in the cited
`web-lib` rows.

This file complements [`features.md`](features.md) (the narrative tour); it
does not replace it.

## Web request plumbing (A3)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-WEB-01 | `api.get/post/patch/delete` decode JSON and throw a typed `ApiError` (status, message, detail); network failure → status 0 | apps/web/src/lib/api-client.ts | web-lib |
| F-WEB-02 | `useResource` drops stale responses (only the newest request writes state) and never sets state after unmount | apps/web/src/lib/use-async.ts | web-lib |
| F-WEB-03 | A bad `[id]` segment answers 400, never reaches SQL | apps/web/src/lib/route-utils.ts | web-lib |
| F-WEB-04 | `proxyWorker` forwards the worker's error detail and status; unreachable → 502 "Worker unreachable" | apps/web/src/lib/route-utils.ts | web-lib |
| F-WEB-05 | API routes parse ids and proxy the worker through `route-utils` | apps/web/src/app/api/** | docs |

## Navigation (A1)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-NAV-01 | Palette ranking: exact > prefix > word-prefix > substring, stable ties, empty query → pages only | apps/web/src/lib/command-palette.ts | web-lib |
| F-NAV-02 | `?` and single-letter shortcuts never fire in input/textarea/select/contenteditable (or during IME) | apps/web/src/lib/shortcuts.ts | web-lib |
| F-NAV-03 | ⌘/Ctrl+K opens the command palette; ⌘/Ctrl+J toggles Ask Agent | apps/web/src/lib/shortcuts.ts | web-lib |
| F-NAV-04 | `?` shows the shortcut list, rendered from the single `SHORTCUTS` table | apps/web/src/components/ShortcutHelp.tsx | ui |
| F-NAV-05 | A non-empty query always ends with exactly one "Ask Agent: <query>" row | apps/web/src/lib/command-palette.ts | web-lib |

## Needs You (A2)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-NEED-01 | Counting rule: blocked + live undecided plans, each task counted once; reuses `isAwaitingPlanDecision`; `GET /api/needs-you` | apps/web/src/lib/task-steering.ts | web-lib |
| F-NEED-02 | One shared poll per tab: one timer and one fetch per tick for N subscribers; last unsubscribe stops it | apps/web/src/lib/needs-you.ts | web-lib |
| F-NEED-03 | The poll skips ticks while the tab is hidden | apps/web/src/lib/needs-you.ts | web-lib |

## Ask Agent (A4)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-ASK-01 | History keeps the 20 most recent conversations, most recently updated first (open/rename/delete/new) | apps/web/src/lib/ask-agent-history.ts | web-lib |
| F-ASK-02 | Secret-looking values are masked before history is stored | apps/web/src/lib/ask-agent-history.ts | web-lib |
| F-ASK-03 | A different storage version or corrupt JSON is discarded without throwing | apps/web/src/lib/ask-agent-history.ts | web-lib |
| F-ASK-04 | Undecided proposals are stored as stale; the worker session id is never stored | apps/web/src/lib/ask-agent-history.ts | web-lib |
| F-ASK-05 | Composer keys: Enter sends, Shift+Enter newline, IME untouched, ↑/↓ recall prompts | apps/web/src/lib/ask-agent-composer.ts | web-lib |
| F-ASK-06 | `@TASK-KEY` / `@repo:name` / `@idea:id` mentions resolve into a context block; failures leave the raw token | apps/web/src/lib/ask-agent-composer.ts | web-lib |
| F-ASK-07 | Export a conversation as Markdown (secrets masked) | apps/web/src/lib/ask-agent-composer.ts | web-lib |
| F-ASK-08 | Slash command menu (`/new`, `/clear`, `/export`, `/history`, `/help`) | apps/web/src/lib/ask-agent-composer.ts | web-lib |
| F-ASK-09 | Edit and resend after a stopped answer | apps/web/src/lib/ask-agent-composer.ts | web-lib |
| F-ASK-10 | Panel wiring: history list, slash menu, mentions, export, edit-and-resend | apps/web/src/components/AskAgentPanel.tsx | ui |
| F-ASK-11 | A reopened conversation sends its transcript on the agent engine's first turn | apps/worker/src/routes/assistant.py | worker |

## Connectivity (A5)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-CONN-01 | State machine online / offline / server-down / worker-down (2-failure debounce) | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-02 | "Restored" fires exactly once per outage | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-03 | Per-request toasts the banner already explains are suppressed | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-04 | Panels reload on restored: listeners called once, unsubscribe works, a throwing listener is isolated | apps/web/src/lib/connectivity-events.ts | web-lib |

## Tasks list (A6)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-TASK-01 | Search query capped at 8 terms, each ≤ 100 chars | apps/web/src/lib/task-search.ts | web-lib |
| F-TASK-02 | A task matches only if every term (case-insensitive) hits a list field; grid and board share the matcher | apps/web/src/lib/task-search.ts | web-lib |
| F-TASK-03 | Only http(s) URLs are linkified, `rel="noopener noreferrer"`; trailing punctuation excluded | apps/web/src/lib/linkify.ts | web-lib |
| F-TASK-04 | Shared `EmptyState` replaces ad-hoc empty-list texts | apps/web/src/components/EmptyState.tsx | ui |
| F-TASK-05 | `/tasks` honours `?status=a,b` (unknown ignored) and `?q=` | apps/web/src/lib/task-search.ts | web-lib |

## Analytics (A7)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-ANL-01 | Avg output tokens/s per vendor (Σ output ÷ Σ agent-active seconds) | apps/web/src/lib/analytics-metrics.ts | web-lib |
| F-ANL-02 | Avg tokens per task: input (incl. cache reads/writes) vs output | apps/web/src/lib/analytics-metrics.ts | web-lib |
| F-ANL-03 | Metrics are zero-division safe (null, never NaN/Infinity) | apps/web/src/lib/analytics-metrics.ts | web-lib |
| F-ANL-04 | Statistics modal with the tabular breakdown | apps/web/src/components/AnalyticsStatisticsModal.tsx | ui |
| F-ANL-05 | The worker records CLI token usage on the `cost_update` event (keys omitted when the vendor reports none) | apps/worker/src/services/runner/attempt.py, apps/worker/src/services/agent_backends.py | worker |

## Prompt-injection hygiene (B1)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-SEC-01 | Zero-width / bidi / tag invisible characters are stripped from task text | apps/worker/src/services/injection_scan.py, apps/web/src/lib/injection-scan.ts | worker |
| F-SEC-02 | Override phrases are flagged, never removed; a task is never refused | apps/worker/src/services/injection_scan.py, apps/web/src/lib/injection-scan.ts | worker |
| F-SEC-03 | Imperatives hidden in HTML comments (incl. unterminated) are flagged | apps/worker/src/services/injection_scan.py, apps/web/src/lib/injection-scan.ts | worker |
| F-SEC-04 | Description, acceptance and failure evidence are fenced in entity-escaped `<untrusted_task>` / `<untrusted_evidence>`; breakout escaped | apps/worker/src/services/runner/prompt.py | worker |
| F-SEC-05 | Ingress (task form, webhooks, A2A, imports) sanitises and emits `injection_sanitised` | apps/web/src/lib/injection-ingress.ts | web-lib |
| F-SEC-06 | Python/TS parity via the shared fixture `apps/worker/tests/fixtures/injection_cases.json` | apps/worker/tests/fixtures/injection_cases.json | worker |

## Action on completion (B2)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-PCA-01 | Validator accepts task/skill shapes, null clears, rejects `script` / missing target / bad trigger | apps/web/src/lib/post-completion-action.ts | web-lib |
| F-PCA-02 | Trigger matrix: test/done = success, failed/blocked = failure; on_success / on_failure / always | apps/worker/src/services/post_completion.py | worker |
| F-PCA-03 | Self-reference and in-chain targets are refused | apps/worker/src/services/post_completion.py | worker |
| F-PCA-04 | `triggered_by_task_id` chain capped at 3 automatic hops; cycles refused | apps/worker/src/services/post_completion.py | worker |
| F-PCA-05 | Cancelled (and gate-suspended) tasks never fire | apps/worker/src/services/post_completion.py | worker |
| F-PCA-06 | Migration 004 is idempotent (`ADD COLUMN IF NOT EXISTS`) | database/migrations/004_post_completion_action.sql | db |
| F-PCA-07 | `PATCH /api/tasks/[id]` validates the action (400 on invalid, self-reference, missing target) | apps/web/src/app/api/tasks/[id]/route.ts | docs |
| F-PCA-08 | An enqueue not marked `X-DevServer-Triggered` clears the stale `triggered_by_task_id` link; skill/research tasks fire their action too | apps/web/src/app/api/tasks/[id]/enqueue/route.ts, apps/worker/src/services/skill_runner.py | docs |

## Model registry

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-MODEL-01 | The Google and OpenAI pickers offer only slugs the pinned CLI serves; every retired slug is remapped to a current one at spawn | apps/worker/src/services/agent_backends.py | worker |
| F-MODEL-02 | Migration 005 rewrites stored retired Google models (live tasks, templates, repos, A2A peers, subscription System LLM), leaves finished tasks and other vendors alone, and is idempotent | database/migrations/005_model_renames.sql | db |

## Release check (B3)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-UPD-01 | Release version parsing and comparison (`v` prefix, numeric order, unknown on garbage) | apps/worker/src/services/release_check.py | worker |
| F-UPD-02 | A dismissed release hides only that release | apps/web/src/lib/update-notice.ts | web-lib |
| F-UPD-03 | Network / GitHub failure yields `unknown` and the notice shows nothing | apps/worker/src/services/release_check.py, apps/web/src/lib/update-notice.ts | worker |
| F-UPD-04 | 6 h in-process cache (30 min for failures) | apps/worker/src/services/release_check.py | worker |
| F-UPD-05 | `update_notify_enabled=false` skips the network call | apps/worker/src/services/release_check.py | worker |
| F-UPD-06 | Update command chosen by deployment / OS | apps/web/src/lib/update-notice.ts | web-lib |

## Visual, catalogue, restyle (V, C, R)

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-UI-01 | Cockpit tokens: compact shell, 6 px radius, mono token, WCAG AA accents | apps/web/src/app/cockpit.css | ui |
| F-CAT-01 | Feature-coverage report: rows without tests, citations without rows | scripts/feature-coverage.mjs | ci |
| F-STYLE-01 | Every worker module and web `lib/*` file starts with a purpose docstring | apps/worker/src/**, apps/web/src/lib/** | docs |

## Dashboard UI port

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-UI-02 | Sidebar collapsed preference persists under `devserver.sidebar.collapsed` and round-trips both states | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-03 | Sidebar collapsed parser treats anything other than `"1"` as expanded | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-04 | Sidebar preference storage falls back to expanded when missing or throwing | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-05 | Collapsible sidebar rail applies on desktop viewports only | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-06 | Sidebar gutter CSS variable publishes `0px` on mobile and the rail width on desktop | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-07 | Sidebar toggle persists the rail on desktop and toggles the overlay drawer unpersisted on mobile | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-08 | Sidebar toggle button sets viewport-appropriate title, aria-label and aria-expanded | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-09 | `isDenseRoute` matches full-viewport routes (`/sessions`, `/ideas`, `/logs`) and their subpaths | apps/web/src/lib/sidebar-state.ts | web-lib |
| F-UI-10 | `clampSize` rounds and clamps dragged split-pane sizes into pane bounds | apps/web/src/lib/split-width.ts | web-lib |
| F-UI-11 | `parseStoredSize` clamps remembered split-pane widths and ignores missing or invalid values | apps/web/src/lib/split-width.ts | web-lib |
| F-UI-12 | `resizeKeyAction` maps arrow keys to the divider orientation and Home/End to bounds | apps/web/src/lib/split-width.ts | web-lib |
| F-NAV-06 | Palette term matching finds a task when every typed word matches its row, ranked below direct matches | apps/web/src/lib/command-palette.ts | web-lib |
| F-NAV-07 | Palette lists matching repos and templates after pages and tasks of equal match strength (omitted when query is empty) | apps/web/src/lib/command-palette.ts | web-lib |
| F-NAV-08 | Palette includes matching actions unranked and uncapped before the Ask Agent row | apps/web/src/lib/command-palette.ts | web-lib |
| F-NAV-09 | Ask Agent row reads "Ask Agent…" on an empty query and "Ask Agent: <query>" when non-empty | apps/web/src/lib/command-palette.ts | web-lib |
| F-CONN-05 | Connectivity state machine reports `database-down` after two failing DB probes and prioritises it over `worker-down` | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-06 | Connectivity state machine reports `no-internet` when the dashboard answers while the browser is offline, falling back to `offline` on probe failure | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-07 | Degraded connectivity probes back off exponentially (3 s, 6 s, 12 s, 15 s) and reset to healthy cadence on recovery | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-08 | Connectivity presentation assigns severity (`warning` vs `danger`) and explanatory copy for every degraded status | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-09 | Outage clock and retry countdown formatters render human durations and non-negative retry seconds | apps/web/src/lib/connectivity.ts | web-lib |
| F-CONN-10 | Toast suppression hides 503/network errors during `database-down`, network errors during `no-internet`, and dispatches `devserver:connectivity-probe` | apps/web/src/lib/connectivity.ts | web-lib |
| F-TASK-06 | Task action bar chooses one primary action by status, falling back to Back to Tasks when nothing is actionable | apps/web/src/lib/task-actions.ts | web-lib |
| F-TASK-07 | Every task status has one primary action and at most three secondary buttons | apps/web/src/lib/task-actions.ts | web-lib |
| F-TASK-08 | Delete is always offered and destructive actions stay off the bar at the end of the `⋯` menu | apps/web/src/lib/task-actions.ts | web-lib |
| F-TASK-09 | Every visible task action is placed exactly once under its status and repository visibility rules | apps/web/src/lib/task-actions.ts | web-lib |
| F-TASK-10 | Task posture line always emits a workspace segment (worktree, local folder, or no repository) followed by a git segment | apps/web/src/lib/task-posture.ts | web-lib |
| F-TASK-11 | Task posture shows the git flow for remote heavy tasks (`Branch + PR`, `Direct commit`, `Patch`, `Untracked`) | apps/web/src/lib/task-posture.ts | web-lib |
| F-TASK-12 | Local repos always read "never pushes", light tasks show "No git", and every segment has a one-sentence tooltip | apps/web/src/lib/task-posture.ts | web-lib |
| F-TASK-13 | Task form Advanced summary reads "defaults" when every advanced field matches its default | apps/web/src/lib/task-form-advanced.ts | web-lib |
| F-TASK-14 | Task form Advanced detects and summarises non-default vendor/model, billing, backup and post-completion action in display order | apps/web/src/lib/task-form-advanced.ts | web-lib |
| F-TASK-15 | Task form Advanced ignores model differences until registry defaults load and clips long summary labels | apps/web/src/lib/task-form-advanced.ts | web-lib |
| F-TASK-16 | Task form Advanced auto-opens when a template, prefill or edited task introduces a new non-default field | apps/web/src/lib/task-form-advanced.ts | web-lib |
| F-TASK-18 | `buildTaskRequestBody` preserves exact POST/PATCH key order and coerces empty repo, blank models and same-vendor backup to null | apps/web/src/lib/task-form-body.ts | web-lib |
| F-SET-01 | `APP_AREAS` defines unique area ids with non-empty labels and `general` as the default | apps/web/src/lib/settings-areas.ts | web-lib |
| F-SET-02 | `envAreas` lists one `env:<group>` area per loaded group and keeps one fallback area while loading or empty | apps/web/src/lib/settings-areas.ts | web-lib |
| F-SET-03 | `resolveSettingsArea` resolves known app areas and falls back to `general` for missing or unknown ids | apps/web/src/lib/settings-areas.ts | web-lib |
| F-SET-04 | `resolveSettingsArea` validates `env:` areas against loaded groups while trusting deep links until groups load | apps/web/src/lib/settings-areas.ts | web-lib |
| F-SET-05 | Settings area helpers map app areas to `SettingsForm` sections and round-trip env group names | apps/web/src/lib/settings-areas.ts | web-lib |
| F-SESS-01 | Task-less CLI sessions group under one row per working-folder name across CLIs | apps/web/src/lib/session-groups.ts | web-lib |
| F-SESS-02 | Sessions sharing a task key collapse into one row ordered live first, then newest | apps/web/src/lib/session-groups.ts | web-lib |
| F-SESS-03 | `orphanTitle` names a task-less session by its folder basename, falling back to its label | apps/web/src/lib/session-groups.ts | web-lib |
| F-SESS-04 | Transcript theme defaults to dark, switches only on `"light"`, toggles, and persists under a `devserver.` key | apps/web/src/lib/transcript-theme.ts | web-lib |
| F-SESS-05 | Light and dark transcript palettes define the exact same set of CSS variables | apps/web/src/lib/transcript-theme.ts | web-lib |
| F-IDEA-01 | `buildTreeIndex` orders sibling ideas by `sort_order` then `id` and lifts orphans with missing parents to root | apps/web/src/lib/idea-tree.ts | web-lib |
| F-IDEA-02 | `planMove` reorders within a folder by writing only rows whose position changed | apps/web/src/lib/idea-tree.ts | web-lib |
| F-IDEA-03 | `planMove` re-parents into another folder or root (`null`) and renumbers the source folder | apps/web/src/lib/idea-tree.ts | web-lib |
| F-IDEA-04 | `canMoveUnder` and `planMove` refuse drops onto a node itself or into its own subtree | apps/web/src/lib/idea-tree.ts | web-lib |
| F-IDEA-05 | `appendSortOrder` places a new idea after its siblings, including legacy all-zero rows | apps/web/src/lib/idea-tree.ts | web-lib |

## Security

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-SEC-01 | State-changing requests and WebSockets from another site's page are refused, by the web tier and by the worker; only real asset paths skip the admin gate | apps/web/src/lib/request-guard.ts, apps/worker/src/services/browser_guard.py | web-lib |
| F-SEC-02 | The live-updates WebSocket follows the page's host unless a non-loopback URL is configured | apps/web/src/lib/ws-url.ts | web-lib |
| F-SEC-03 | Stored secrets reach the browser only as a mask; sending the mask back keeps the stored value, and it is never tested against another server | apps/worker/src/routes/env_config.py, apps/web/src/lib/secret-mask.ts | worker |
| F-SEC-04 | Webhook bodies over 5 MB are refused without being read to the end | apps/web/src/lib/webhooks/handler.ts | web-lib |
| F-SEC-05 | `.env` writes accept known settings only, refuse line breaks and quote values so a shell reads them as data | apps/worker/src/routes/env_config.py | worker |
| F-SEC-06 | API keys and tokens are masked in log lines | apps/worker/src/services/log_redaction.py | worker |
| F-SEC-07 | Recalled memory is fenced as untrusted evidence and the task title stays on one line | apps/worker/src/services/runner/prompt.py | worker |

## Recall (RAG) and golden sets

| ID | Behaviour | Source | Layer |
|---|---|---|---|
| F-RAG-01 | Memory recall does not fall below its golden baseline, with and without an embedding model | apps/worker/src/services/memory.py | worker |
| F-RAG-02 | Code and doc search does not fall below its golden baseline, and ranks several repos together | apps/worker/src/services/corpus.py | worker |
| F-RAG-03 | Model outages, wrong models and interrupted jobs never leave files silently unsearchable | apps/worker/src/services/corpus.py, apps/worker/src/services/embeddings.py | worker |
| F-EVAL-01 | Python and TypeScript secret redaction agree on every golden case; every rule has one | apps/worker/src/services/secret_rules.py, apps/web/src/lib/a2a/redact.ts | worker |
| F-EVAL-02 | Every error-classifier rule is reachable and has a golden case | apps/worker/src/services/error_classifier.py | worker |
