# Design Decisions

The reasoning behind the main shapes in the code. For the module-by-module walkthrough see [architecture.md](architecture.md). Back to the [README](../README.md).

> These decisions shaped DevServer, the open-source MVP. They still shape [DevAgentForce →](https://github.com/sergiovision/DevAgentForce), the product it grew into.

## 1. Multi-vendor agent backends

DevServer isn't locked to one AI provider. The `AgentBackend` abstraction covers four vendors out of the box:

| Vendor | CLI Binary | Picker models (default first) | Source of the IDs |
|---|---|---|---|
| `anthropic` | `claude` | **Claude Sonnet 5.6**, **Opus 5.6**, Fable 5.2, Haiku 5.5, Sonnet 5.5, Opus 5.5, Fable 5.1 | Anthropic models page |
| `google` | `agy` | **Gemini 4 Hydrogen**, **Gemini 4 Neon**, **Gemini 4 Carbon**, **Gemini Helium** (High/XHigh/Medium/Low; Carbon has no XHigh), Orchestrator (Neon / Carbon), Claude Opus / Sonnet 5.5 via Antigravity | `agy models` (Antigravity CLI 1.6.1) |
| `openai` | `codex` | **GPT-6.3 Astra**, **GPT-6.2 Sol / Astra**, GPT-6.1 Terra / Sol, GPT-6 Astra / Sol / Luna, GPT-5.6 Sol / Terra / Luna | model catalogue in codex-cli 0.179.0 |
| `glm` | `claude` | **GLM-5.3**, 5.2, 5.1, 5 Turbo, 5 — the Claude CLI against Zhipu's Anthropic-compatible API | Zhipu `/models` API |

Older models (Claude 4.x and 5, Gemini 3.x and 4 Argon, GPT-5.2–5.5, GLM-4.x) are marked `deprecated`: hidden from the pickers, still accepted where a task or repo already stores them. Slugs a CLI has stopped serving are remapped to their successor at spawn (`_LEGACY_MODEL_ALIASES` on the Google and OpenAI backends); migration `005_model_renames.sql` also rewrites the stored Google ones.

**Floating aliases.** A stored model may be an alias instead of an ID: `claude-opus-latest`, `claude-sonnet-latest`, `claude-haiku-latest`, `claude-fable-latest`; `gpt-latest`, `gpt-astra-latest`, `gpt-sol-latest`, `gpt-terra-latest`, `gpt-luna-latest`; `gemini-hydrogen-latest`, `gemini-neon-latest`, `gemini-carbon-latest`, `gemini-helium-latest` (plus `-xhigh-latest` / `-medium-latest` / `-low-latest` where agy serves the tier). Aliases of retired lines keep working: Argon and Pro follow Carbon, Flash follows Hydrogen. [`model_aliases.py`](../apps/worker/src/services/model_aliases.py) parses family and version out of each registry slug and picks the highest version, never the list order, so adding `claude-opus-6` to `VENDOR_MODELS` moves every task, repo default and System LLM setting that holds `claude-opus-latest`. Resolution happens in exactly two places: when the agent subprocess is spawned and when the System LLM setting is read. The registry endpoint publishes each alias with its current target, so the dashboard shows *Claude Opus — latest (→ claude-opus-5-6)* without a second copy of the rules. Concrete IDs and free-form strings pass through unchanged.

Each task carries `agent_vendor`, `claude_model`, and `claude_mode` (billing mode: `api` or `max`). The worker dispatches to the right backend automatically. Adding a new vendor is one `AgentBackend` subclass, a `register_backend()` call and its models in `VENDOR_MODELS`.

> **Note — Google migrated to the Antigravity CLI.** Google retired the Gemini CLI on 2026-06-18 (`gemini` commands now return *410 Gone*). The Google backend now drives Google's replacement, the **Antigravity CLI** (`agy`), reusing the same Gemini API key and Google AI Pro/Ultra subscription. Install with `curl -fsSL https://antigravity.google/cli/install.sh | bash`.

**Billing modes are vendor-agnostic.** `api` inherits the vendor's API-key env var; `max` strips it so the CLI uses its own subscription login. That means you can run a task on **Claude Max**, **ChatGPT Plus** (`codex login`), or **Google AI Pro / Ultra** without per-token metering. For Google, sign in once with `agy` (the Google account holding the subscription), set the task's billing to **Max**, and pick `gemini-4-hydrogen-high`. In `api` mode the worker reuses your existing `GEMINI_API_KEY` (bridged to `ANTIGRAVITY_API_KEY`).

📂 [`apps/worker/src/services/agent_backends.py`](../apps/worker/src/services/agent_backends.py)

## 2. Auto-failover between vendors

Each task can have a `backup_vendor` and `backup_model`. When the primary vendor exhausts its retries, or cannot serve the task at all (rate limit, quota, outage), the runner automatically switches:

- Switches to the backup vendor's `AgentBackend`
- Clears the session (sessions can't be resumed cross-vendor)
- Commits any in-progress work
- Runs a fresh retry loop with the backup vendor/model

This means a rate-limited Anthropic task can transparently continue on GLM or Google — no manual intervention.

## 3. Error-class-aware retries, not blanket re-runs

The naive "append stderr, retry" loop costs a full Claude session per attempt. DevServer runs verifier/agent output through 20 regex rules spanning Python, TypeScript / Node, C# / .NET, Rust, Go, Java, Git, and shell. Each matched rule produces a structured `ErrorClass(key, hint, severity)`:

- **`recoverable`** errors (import error, test failure, TS compile error) inject a surgical remediation hint into the next retry's prompt.
- **`hard`** errors (merge conflict, `git nothing to commit`, `command not found`, permission denied) escalate immediately — no more retries.
- A `recoverable` class that repeats across two attempts escalates too, on the theory that "same error twice" means the agent is stuck.

📂 [`apps/worker/src/services/error_classifier.py`](../apps/worker/src/services/error_classifier.py)

## 4. Multi-language repo map

Before any agent subprocess starts, the worker builds a regex-based symbol index covering classes, functions, and types across 11 languages. This ~4 KB block in the prompt eliminates "file not found" retries by giving the agent an accurate picture of what exists and where.

📂 [`apps/worker/src/services/repo_map.py`](../apps/worker/src/services/repo_map.py)

## 5. Rate-limit hardening

Concurrent tasks hitting vendor rate limits are handled at two levels:

1. **Per-subprocess 429 backoff** — a vendor 429 is retried by `retry_async` with a `Backoff((30, 60, 120), jitter=10)` policy without consuming a task-level attempt. With a usable backup configured, the task fails over at once instead of waiting.
2. **Minimal retry prompts** — resumed sessions receive only the error/remediation block, not the full context again, cutting per-retry token usage by ~50%.

📂 [`runner/agent_call.py`](../apps/worker/src/services/runner/agent_call.py) · [`runner/prompt.py`](../apps/worker/src/services/runner/prompt.py)

### Provider failures are not work failures

A retry fixes wrong code; it does not fix an empty quota. The loop used to spend attempts on both, so a short outage could fail a task whose work was fine. Now the CLI's error channel is checked first. A limit or outage never uses up an attempt: the backup takes over, or the task leaves its worker slot and waits in the queue until the provider's stated reset, for six hours at most. A rejected API key stops the run, because a silent switch to a subscription login would bill the wrong account and hide the problem. The cost is a set of patterns that must follow the vendors' wording; they are pinned by a golden set, and an unknown message is treated as failed work, as before.

📂 [`provider_failure.py`](../apps/worker/src/services/provider_failure.py) · [`runner/parking.py`](../apps/worker/src/services/runner/parking.py)

### One worktree per task, admission by mode

One shared worktree per repo forced tasks to run one at a time and reset the previous task's files. A worktree per task removes both limits, and git itself keeps two tasks off one branch. What remains is work that really overlaps: two direct commits to the default branch, or two tasks in one local folder. Those wait for each other, by a small rule over lease modes rather than one lock for everything. The price is disk space, so finished worktrees are removed after a retention period.

📂 [`repo_lock.py`](../apps/worker/src/services/repo_lock.py) · [`worktree_sweep.py`](../apps/worker/src/services/worktree_sweep.py)

## 6. Governance-grade OpenTelemetry (opt-in)

DevServer can export its entire task pipeline as OpenTelemetry spans to any OTLP collector (Langfuse, Grafana Tempo, Datadog, Jaeger). It's wired at the **single `store.emit_event` chokepoint** every task event already flows through, so one wrapper covers all ~16 event types: a per-task root span is opened at task start, each event becomes a span event, and the run closes at the terminal status. Beyond the standard GenAI attributes (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.*`), spans carry **DevServer-only governance attributes** — `devserver.reality_score`, `devserver.budget.cost_usd` / `.wall_seconds`, `devserver.preflight.secret_hits`, `devserver.error_class`, `devserver.vendor_failover`, `devserver.final_status` — the richest agent telemetry, in your own stack.

It is **fully opt-in and zero-overhead**: a no-op unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set *and* the optional `otel` extra is installed (`uv sync --extra otel`), so deployments that don't use it pay nothing.

📂 [`apps/worker/src/services/telemetry.py`](../apps/worker/src/services/telemetry.py)

## 7. Patterns, named

The code uses a handful of well-known patterns, each where it removes a real problem rather than for its own sake:

| Pattern | Where | Why it is there |
|---|---|---|
| **Strategy** | `AgentBackend` subclasses in [`agent_backends.py`](../apps/worker/src/services/agent_backends.py) | Each vendor CLI differs in argv, env, output and 429 shape; the runner never branches on vendor. |
| **Registry** | `register_backend()`, `VENDOR_MODELS`, `RunningTasks` | One lookup point: tests plug a fake backend in; cancel finds the live run. |
| **Context object** | `TaskContext` in [`runner/context.py`](../apps/worker/src/services/runner/context.py) | Phases share state explicitly instead of through 30 local variables in one function. |
| **Parameter object** | `AgentInvocation` in [`runner/agent_call.py`](../apps/worker/src/services/runner/agent_call.py) | Eleven arguments become one immutable, named value. |
| **Result type / state machine** | `Verdict` + `AttemptResult` in [`runner/results.py`](../apps/worker/src/services/runner/results.py) | Control flow is data: the loop and the outcome are `match` statements, not `break`/`continue` webs. |
| **Repository functions / unit of work** | [`runner/store.py`](../apps/worker/src/services/runner/store.py), [`repo_lock.py`](../apps/worker/src/services/repo_lock.py) | SQL stays out of orchestration; every write is one short transaction. |
| **Lease with heartbeat** | [`repo_lock.hold()`](../apps/worker/src/services/repo_lock.py) | A crashed worker's lock expires; a live one is never mistaken for stale. |
| **Circuit breaker** | [`budget.py`](../apps/worker/src/services/budget.py) | A runaway retry loop stops at a cost or wall-clock cap. |
| **Retry policy object** | `Backoff` + `retry_async` in [`retry.py`](../apps/worker/src/services/retry.py) | The schedule is data; the loop is written once. |
| **Fan-out dispatcher (observer)** | [`notify/`](../apps/worker/src/services/notify/) | Telegram, Discord and push backends receive typed events; a failing channel never blocks another. |
| **Adapter** | [`import_sources/`](../apps/worker/src/services/import_sources/) | Confluence is one pluggable source behind a common interface. |
| **Dependency injection** | webhook firing in [`apps/web/src/lib/webhooks/`](../apps/web/src/lib/webhooks/) | The HTTP handler is tested with a fake data-access object, no database. |

