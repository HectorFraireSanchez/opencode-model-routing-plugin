# OpenCode Model Routing Plugin

[![Tests](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Usage-aware adaptive model routing for **OpenCode 2.6.4**. It starts with the cheapest capable route, changes the model and reasoning level at task and verification boundaries, protects subscription allowances with configurable thresholds, and falls back to free or other authorized providers. It is one local plugin with no runtime dependencies and no extra classification requests.

You need OpenCode 2.6.4 and its free models. [OpenCode Go](https://opencode.ai/docs/console/go) and a ChatGPT sign-in are optional.

## Install

**Copy `adaptive-routing/` into your global OpenCode config folder, right next to `opencode.json`.** Use `opencode debug paths` and look for the `config` line if you are unsure where it is:

| System | Default destination |
| --- | --- |
| Windows | `%USERPROFILE%\.config\opencode\adaptive-routing\` |
| macOS / Linux | `~/.config/opencode/adaptive-routing/` |

### 1. Copy the plugin folder

Run these from this repository's root. If `opencode debug paths` shows custom config or state paths, use those paths instead.

**Windows (PowerShell):**

```powershell
$config = "$env:USERPROFILE\.config\opencode"
New-Item -ItemType Directory -Force "$config", "$env:USERPROFILE\.local\state\opencode" | Out-Null
Copy-Item -Recurse -Force .\adaptive-routing $config
Test-Path "$config\adaptive-routing\index.js" # True
```

**macOS / Linux:**

```sh
mkdir -p ~/.config/opencode ~/.local/state/opencode
cp -R adaptive-routing ~/.config/opencode/
test -f ~/.config/opencode/adaptive-routing/index.js && echo OK
```

The config folder should contain `opencode.json` and `adaptive-routing/index.js` (alongside `policy.mjs`, `usage.mjs`, and `package.json` inside `adaptive-routing/`). No `npm install` is needed.

### 2. Add the config

Open `opencode.json` (or `opencode.jsonc` if that is what you use) **in the OpenCode config folder**. From [`examples/opencode.json`](examples/opencode.json):

- **Existing config:** add the `./adaptive-routing` entry to `plugins`. Add the free `summary` and `compaction` model settings under `agents`, keeping the rest of your agent configuration. Use `"warming": false` to avoid warming requests.
- **New config:** copy the example to `opencode.json` in the config folder.
- **Both:** set `stateDirectory` to the full path to the writable directory created in step 1. Use double backslashes in a Windows JSON path, or forward slashes such as `C:/Users/your-name/.local/state/opencode`. On macOS/Linux use an absolute path; `~` is not expanded here.

`"package": "./adaptive-routing"` means “load the folder next to this config file.” The old wildcard provider-deny policy is unnecessary and can hide providers. If upgrading, remove the old **plugin-specific** policies and Google options; keep any unrelated policies you rely on. Keep `chatGPTCredential` out of any config you commit.

The optional `budget` block in the example configures allowance protection. Defaults are safe; tune them to your plan and working style (see [Usage-aware routing](#usage-aware-routing)).

### 3. Connect providers and add the workflow instructions

- **OpenCode Go:** sign in with the OpenCode account that has Go and check that `opencode-go` models appear in `/models`. The router uses your existing OpenCode connection. No Go key or organization ID belongs in the plugin config.
- **Optional ChatGPT:** use **Sign in with ChatGPT** in OpenCode. Run `opencode auth list --format json`; under `openai`, copy the stored OAuth connection's `id` into `chatGPTCredential` in the plugin entry. Remove this option if you do not use ChatGPT. A direct OpenAI API key, including one loaded from a project's environment, is not used by the router.
- **Skills:** append [`examples/AGENTS.md`](examples/AGENTS.md) to the `AGENTS.md` in your OpenCode config folder or to a project's `AGENTS.md`. Keep your existing skill instructions.

If the Windows desktop app is running and `opencode` is not on `PATH`, get the CLI with `$cli = (Get-Process opencode-cli | Select-Object -First 1).Path`, then run `& $cli debug paths` or `& $cli auth list --format json`.

### 4. Verify

Run `/reload` in OpenCode, then `/routing status`. It should report `auto` for a new installation, the active model, and a compact Go/ChatGPT usage line. `/routing models` lists models that pass the current profile and connection checks. `/routing usage` shows the local usage ledger, learned allowance rates, and task outcomes. Send a short prompt and check `routing.jsonl` in your state directory for the selected and executed models.

## How models are chosen

| Work | Default route in `auto` when available |
| --- | --- |
| Typos, small edits, exploration, documentation, final verification | DeepSeek Flash Free or Nemotron Lightning Free; lightweight Go fallbacks such as Hy4 Flash |
| Implementation, planning, debugging | Qwen 3.8 Flash `medium` on Go; DeepSeek V4.1 Flash `high` or GLM 5.3 Flash for alternatives |
| General subagent work | Claude Haiku 5.5 `medium` on Go; Qwen 3.8 Flash `medium` as an alternative |
| Complex implementation | DeepSeek V4.1 Flash `high` on Go; escalation can use DeepSeek V4 Pro, GLM 5.4, Qwen4 Max, or Kimi K3.1 Pro |
| Architecture, data integrity, security-sensitive changes | GLM 5.4 `high` or Qwen4 Max `high` on Go; ChatGPT Sol `high` or Astra `high` on escalation or availability fallback |
| Independent review | Start with an eligible inexpensive model from a different implementation family; use Haiku `high`, GLM 5.4, or stronger alternatives when needed |
| Images, PDF, audio, or video | Filter for the actual attachment types; try eligible free models before Go options such as Haiku, MiMo, or Gemini Argon **through Go** |

The table describes task and capability tiers, not a universal quality benchmark or real-time price comparison. Actual selection also depends on context size, attachments, available variants, credentials, cooldowns, and the usage ledger.

## Usage-aware routing

The router keeps a small local ledger in OpenCode plugin storage. It tracks:

- **Actual step usage:** tokens (including cache read/write), reported cost, model, reasoning variant, and outcome from `session.step.*` events.
- **Actual Go allowance:** `opencode.allowance`, `billing_source`, `list_cost`, and billed tokens from documented OpenCode Console inference response fields. The response body is read in memory from a clone and is never logged. A reported `billing_source: "balance"` immediately pauses automatic Go routing so extra paid balance is never used automatically.
- **Model-specific Go allowance rates:** learned from observed `allowance / tokens` per model, with catalog pricing as a fallback estimate until samples exist.
- **Provider meters:** authoritative Go rolling/weekly/monthly meters and Console budgets when the running OpenCode exposes `ctx.experimental.usage.limits`; otherwise Go windows are estimated locally from recorded allowance using the documented 5-hour, Monday-UTC weekly, and monthly reset rules (configurable `monthlyResetDay`). ChatGPT 5-hour and weekly percentages are read from `x-codex-*` response headers when present; otherwise they are shown as unknown and local token use is informational.
- **Usage budget guard:** a pool at its soft threshold first avoids premium models; at its hard threshold it is skipped for non-critical work. A configurable critical reserve remains available to high-risk tasks. Per-task share caps limit how much of a subscription allowance one task can consume before automatic downgrade or fallback. `budget.chatgpt` thresholds apply when ChatGPT meters are observed.

Key options (all optional, defaults shown):

| Option | Default | Effect |
| --- | --- | --- |
| `budget.go.monthlyUsd` | `10` | Plan monthly allowance used to convert local Go allowance to percent (Go Plus = `40`) |
| `budget.go.monthlyResetDay` | `1` | UTC day of month for local monthly window reset |
| `budget.go.softPercent` / `hardPercent` | `70` / `90` | Downgrade premium models at soft; block non-critical Go at hard |
| `budget.go.taskSharePercent` / `criticalTaskSharePercent` | `15` / `25` | Maximum share of monthly allowance one task may consume |
| `budget.chatgpt.softPercent` / `hardPercent` | `70` / `90` | Same thresholds for observed ChatGPT windows |
| `budget.chatgpt.taskSharePercent` / `criticalTaskSharePercent` | `20` / `30` | Maximum ChatGPT window percent a task may consume once a baseline is observed |
| `budget.taskExpensiveSteps` | `8` | Maximum premium-model steps in one task before automatic downgrade |
| `budget.context.compactAfterTokens` / `compactShare` | `100000` / `0.55` | Request adaptive compaction at this token count or model window share |
| `budget.context.minStepsBetweenCompactions` | `8` | Minimum steps before another automatic compaction |
| `budget.context.maxToolOutputChars` | `20000` | Trim larger shell outputs in the model-visible result |
| `budget.context.maxRepeatedToolCalls` | `2` | Block identical repeated read/search calls after this many before an edit |
| `budget.cooldownMs` | `60000` | Default persisted cooldown after provider failures |
| `budget.free.requestLimits` | `{}` | Optional per-model 24-hour request limits for free models |

**No extra paid usage is enabled by the plugin.** It never changes billing settings, never allows direct API providers or unapproved endpoints, and only selects models from your existing authorized OpenCode Free, OpenCode Go, and pinned ChatGPT connections. Check that Go **Use balance** and auto-recharge are configured as you intend: the plugin detects balance overage from responses and pauses Go afterward, but it cannot prevent a provider-side setting change.

## Adaptive execution and escalation

- **Task boundaries:** each new prompt classifies the task. Short continuations keep an unfinished task's route state.
- **Within a task:** loading a relevant skill, automatic verification command evidence (a successful test/build/lint command moves to the economical `verify` route; a failure moves to `debug`), `routing_checkpoint` phases, budget thresholds, and premium-step caps can change model and reasoning between steps without waiting for another user prompt. Editing after verification resumes the previous implementation task. Automatic verification revisits count against the normal bounded switch budget.
- **Progressive escalation:** `routing_checkpoint` `failed` gives one targeted retry at the same tier, then escalates. `blocked` / `review-unresolved` escalate within a bounded budget. `reassess` records a phase change with a reason category and concise justification. `handoff` requests an OpenCode native compaction scoped checkpoint and can reroute to the next phase's economical route.
- **Return to economical routes:** `passed` completes the task and the next task starts at the cheapest capable route. Phase changes to verify/routine/explore reset the premium-step counter. Short task share and premium-step caps force a cheaper model instead of letting one task own an expensive model for its whole lifetime.
- **Context economics:** the router estimates tokens (~4 bytes/token) rather than comparing bytes to token limits, tracks cache hit ratios, includes a cache-loss switching penalty in route scoring, blocks duplicate identical reads/searches and duplicate skill loads until an edit, trims oversized shell output, and requests OpenCode's native compaction after tool work when context crosses the configured economic threshold. Compaction runs on your configured free compaction model.
- **Fallback:** for usage limits and temporary failures, native retry tries up to three model changes without resubmitting prompts or replaying a step after a tool starts. Cooldowns and reset times persist across reloads. A rate-limited model shares a provider cooldown only when its provider pool is actually shared; a free-model failure tries remaining free models before a subscription pool. `Retry-After` is respected.
- **Manual overrides:** selecting another eligible model/effort or `/routing pin` keeps that model. `/routing manual` keeps the session's selected model; `/routing free` uses only zero-priced `opencode` catalog routes. Manual and pinned selections bypass automatic budget switching while model, connection, and endpoint guards still apply.

`routing_checkpoint` is compatible with the existing workflow: unknown skills still work, and a skill load cannot override a manual selection or pin. The plugin never installs or replaces your skills.

| Outcome | Use it when |
| --- | --- |
| `passed` | Final verification passed. The next task returns to the cheapest route and outcomes are recorded. |
| `failed` | A check failed. The agent gets one targeted retry at the same tier, then the router may escalate. |
| `blocked` / `review-unresolved` | The work cannot continue or review found unresolved issues. The router escalates within a bounded budget. |
| `reassess` | The work changed phase. Supply a `phase`, a `reason`, and a short `justification`. |
| `handoff` | Context should be compacted into a scoped checkpoint before the next phase. Supply the next `phase` (optional), a reason, and a short justification. |

Desktop **Settings → Model Roles** sets *fixed defaults* for subagents and title generation. Leave **General** and **Explore** on their inherited/default settings to let the router adapt their models to the task. An explicit subagent role model is honored when eligible. The example config uses free models for summaries and compaction; titles are fixed by the plugin without spending inference quota.

## Commands

| Command | Effect |
| --- | --- |
| `/routing status` | Show profile, session model, pin state, ChatGPT OAuth eligibility, and compact Go/ChatGPT/task usage. |
| `/routing models` | List eligible models for this profile and these connections. |
| `/routing usage` | Show the local ledger: Go/ChatGPT window estimates or authoritative meters, learned allowance rates, and task outcomes with allowance per successful task where observed. |
| `/routing auto` | Enable automatic routing and clear this session's pin. |
| `/routing free` | Use only zero-priced `opencode` catalog routes, with no Go or ChatGPT usage; clear this session's pin. |
| `/routing manual` | Keep the session's selected eligible model and variant. |
| `/routing pin` | Keep the current model for this session, even if selecting it produced no model-switch event. |

Selecting another eligible model or effort explicitly overrides routing for that session. Use `/routing auto` to resume. The `auto`, `free`, and `manual` profiles are global; `pin` applies to the current session.

## Observability

`routing.jsonl` in `stateDirectory` keeps structured JSONL audit records (rotated at 1 MB to `routing.jsonl.1`). It records route decisions (model, reasoning variant, task, reason category, estimated context, route score components, skipped models/reasons, budget window snapshot), auto-reroutes, checkpoint verification outcomes, provider failures and cooldown keys, response usage (allowance, billing source, cost, tokens), context trimming and compaction requests, execution usage/cost/cache-read ratio, handoffs, and session idle totals. It does **not** include prompts, file contents, response bodies, credentials, or free-form checkpoint justifications. Tool fingerprints are truncated hashes; raw file paths are not logged.

## Verified, estimated, and unavailable data

- **Verified through OpenCode 2.6.4 APIs and source:** prompt/context/tool/http/retry hook shapes, `experimental.step` hook, native `ctx.session.compact`, `session.step.*`, `session.compaction.*`, `session.idle` token/cost usage, model/variant metadata, endpoint and credential guards. This was verified against the OpenCode `v2.6.4` source tree and simulated with the plugin test harness.
- **Verified from OpenCode Console response fields:** `usage.opencode.allowance`, `billing_source`, `list_cost`, `cost`, and billed tokens in JSON/SSE responses are parsed in memory; actual allowance feeds rates and windows.
- **Estimated locally:** Go window percentages when authoritative meters are unavailable (from recorded allowance divided by configured `monthlyUsd`), ChatGPT token totals when headers are absent, catalog-price cost proxies before model allowance samples exist, and route outcome adjustment until enough tasks are recorded.
- **Unavailable through the OpenCode 2.6.4 Promise plugin context:** the server's internal `UsageLimits` service (Go rolling/weekly/monthly percentages and Console budgets) is not exposed on `ctx`; the plugin feature-detects `ctx.experimental.usage.limits` and uses it when present, otherwise falls back to local accounting. ChatGPT `x-codex-*` headers are not an official OpenCode API; they are parsed defensively when present and reported as unknown otherwise. Free-model daily limits are not exposed; configure `budget.free.requestLimits` if you need local caps beyond cooldowns.

## Model visibility, privacy, and troubleshooting

- **Settings keeps the full catalog.** The plugin does not delete or hide models or providers, or change Desktop's picker switches. An unused model is off for routing and dispatch even if it is still listed in Settings. To hide it from the Desktop picker while keeping its Settings row, turn off its switch under **Settings → Models**. These switches are a Desktop display preference; `/routing models` shows routing eligibility.
- **Project-level privacy approval is not provided by this version.** An eligible provider can receive the working transcript, including attachments and prior tool output. Check your project's data-handling requirements and [provider terms](https://opencode.ai/docs/console/go#privacy) before routing sensitive work. To use a separate direct API configuration without this plugin, disable it in that project's config with `"plugins": ["-adaptive-model-routing"]`.
- **A prompt returns a generic server error:** check `/routing status`, `/routing usage`, and the `blocked` entries in the audit log. Choose an eligible model, or run `/routing auto` if an old selection is pinned. A `budget-*` blocked entry means a pool's threshold or task share cap was reached and no fallback was available.
- **Auxiliary requests are blocked:** summaries and compaction must run on a free model. Set `agents.summary` and `agents.compaction` to a free model as in the example. Titles never call a model while this plugin is active.
- **A provider never gets used:** check `/models`, the active connection, `/routing models`, `/routing usage`, and any existing policies or native agent model overrides. Go's workspace limits, model-specific restrictions, and your configured thresholds still apply.
- **Update:** repeat step 1 and `/reload`. **Remove:** remove the plugin entry from `opencode.json`, remove the copied `adaptive-routing` folder, and `/reload`.

## Limitations

- Routing and budget scoring are heuristic. A prompt can land in a lower or higher tier than a person would choose; `/routing pin` and manual selection are the override.
- Local allowance and window percentages are estimates unless authoritative meters or response headers are present. They cannot see usage from other tools/accounts outside this OpenCode state.
- The plugin cannot change Go **Use balance**/auto-recharge; it detects balance billing from the response and pauses automatic Go routing afterward.
- A model switch can disclose the working transcript to another eligible provider. Check your project's data-handling requirements.
- The endpoint guard covers this plugin's model requests. It is not a sandbox for other plugins, direct shell or network calls, or other applications.
- Model IDs, variants, and prices come from the live OpenCode catalog. Recheck them after catalog updates.

## Development

`adaptive-routing/policy.mjs` holds the task classifier, route tables, and guard rules. `adaptive-routing/usage.mjs` holds the pure ledger, window, scoring, response-usage extraction, and context helpers. `adaptive-routing/index.js` wires those to [OpenCode's native hooks](https://opencode.ai/docs/build/plugins/server). The audit log is metadata-only.

```text
adaptive-routing/
  index.js             OpenCode hooks and session state
  policy.mjs           Task classifier, route tables, guards
  usage.mjs            Ledger, windows, budget scoring, response/context helpers
  policy.test.mjs      Policy unit tests
  checkpoint.test.mjs  Checkpoint, escalation, and fallback tests
  usage.test.mjs       Usage, budget, scoring, parsing, and context unit tests
  adaptive.test.mjs    End-to-end simulated usage limits, phase changes, failures, privacy, and overrides
examples/              Config and AGENTS.md snippets
```

Run `npm test` from `adaptive-routing/` with Node.js 22 or newer. [GitHub Actions](.github/workflows/test.yml) runs the same suite on Node.js 22 and 24.

Sources checked for this implementation: [OpenCode server plugins v2.6.4](https://github.com/anomalyco/opencode/tree/v2.6.4/packages/plugin/src/promise), [OpenCode hooks and session events](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/schema/src/session-event.ts), [OpenCode usage limits schema](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/schema/src/usage-limits.ts), [Console inference cost fields](https://opencode.ai/docs/console/api/inference/#cost), [Go usage limits](https://opencode.ai/docs/console/go/#usage-limits), and [OpenCode compaction](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/core/src/session/compaction.ts).

See [SECURITY.md](SECURITY.md) for vulnerability reporting. [MIT license](LICENSE).
