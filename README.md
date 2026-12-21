# OpenCode Model Routing Plugin

[![Tests](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Usage-aware adaptive model routing for **OpenCode 2.6.4**. It starts with the cheapest capable route, changes the model and reasoning level at task and verification boundaries, protects subscription allowances with configurable thresholds, and can use a verified Google API-key free tier as a first-class capacity lane. It is one local plugin with no runtime dependencies and no extra classification requests.

You need OpenCode 2.6.4 and its free models. [OpenCode Go](https://opencode.ai/docs/console/go) and a ChatGPT sign-in are optional. Direct Google Gemini API-key routing is also optional and must be explicitly verified.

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

`"package": "./adaptive-routing"` means “load the folder next to this config file.” The old wildcard provider-deny policy is unnecessary and can hide providers. If upgrading, remove the old **plugin-specific** policies and Google options; keep any unrelated policies you rely on. Keep credential IDs out of any config you commit; a connection ID is not the key itself, but it may identify your account.

The optional `budget` block configures allowance protection. The optional `googleFree` block enables the verified no-billing Gemini lane (see [Google Free capacity lane](#google-free-capacity-lane)).

### 3. Connect providers and add the workflow instructions

- **OpenCode Go:** sign in with the OpenCode account that has Go and check that `opencode-go` models appear in `/models`. The router uses your existing OpenCode connection.
- **Optional ChatGPT:** use **Sign in with ChatGPT** in OpenCode. Run `opencode auth list --format json`; under `openai`, copy the stored OAuth connection's `id` into `chatGPTCredential` in the plugin entry. Remove this option if you do not use ChatGPT.
- **Optional Google:** use **Gemini API key** in OpenCode. Run `opencode auth list --format json`; under `google`, copy the stored connection's `id` into `googleFree.connection`. Set `googleFree.billingDisabledVerifiedUntil` to a future UTC timestamp after checking that the project has no billing enabled. Remove or disable `googleFree` if billing is enabled or uncertain.
- **Skills:** append [`examples/AGENTS.md`](examples/AGENTS.md) to the `AGENTS.md` in your OpenCode config folder or to a project's `AGENTS.md`. Keep your existing skill instructions.

If the Windows desktop app is running and `opencode` is not on `PATH`, get the CLI with `$cli = (Get-Process opencode-cli | Select-Object -First 1).Path`, then run `& $cli debug paths` or `& $cli auth list --format json`.

### 4. Verify

Run `/reload` in OpenCode, then `/routing status`. It should report `auto` for a new installation, the active model, and compact Go/ChatGPT/Google usage lines. `/routing models` lists models that pass the current profile and connection checks. `/routing usage` shows the local usage ledger, learned allowance rates, Google daily limits, and task outcomes. Send a short prompt and check `routing.jsonl` in your state directory.

## How models are chosen

| Work | Default route in `auto` when available |
| --- | --- |
| Typos, small edits, documentation, exploration | OpenCode free first, then verified Google Flash-Lite, then Go |
| Implementation, planning, debugging | Google 3.8/3.6 Flash first when enabled, then OpenCode free, then Go |
| General subagent work | Google Flash-Lite or OpenCode free, then Go |
| Complex implementation | Google Helium `high`, DeepSeek Free `max`, then Go |
| Architecture, data integrity, security-sensitive changes | Google Hydrogen `high`, then GLM/Qwen premium on Go or ChatGPT escalation |
| Independent review | An eligible model from a different implementation family, with Google treated as its own family |
| Images, PDF, audio, or video | Capability-filtered free routes, including verified Google multimodal routes, before Go |

The table describes task and capability tiers, not a universal quality benchmark or real-time price comparison. Actual selection also depends on context size, attachments, available variants, credentials, cooldowns, and the usage ledger.

## Usage-aware routing

The router keeps a small local ledger in OpenCode plugin storage. It tracks:

- **Actual step usage:** tokens (including cache read/write), reported cost, model, reasoning variant, and outcome from `session.step.*` events.
- **Actual Go allowance:** `opencode.allowance`, `billing_source`, `list_cost`, and billed tokens from documented OpenCode Console inference response fields. The body is read in memory from a clone and is never logged. A reported `billing_source: "balance"` immediately pauses automatic Go routing.
- **Model-specific Go allowance rates:** learned from observed `allowance / tokens` per model, with catalog pricing as a fallback estimate until samples exist.
- **Provider meters:** authoritative Go rolling/weekly/monthly meters and Console budgets when `ctx.experimental.usage.limits` is present; otherwise local Go estimates use the documented 5-hour, Monday-UTC weekly, and monthly reset rules. ChatGPT 5-hour and weekly percentages are read from `x-codex-*` headers when present.
- **Google Free request windows:** per-model daily counts reset at midnight Pacific. No fee is charged under a verified no-billing project; the catalog still reports public list prices, so the plugin uses the explicit attestation rather than catalog price to decide eligibility.
- **Task outcomes:** passed/failed outcome metadata contributes a conservative rework penalty after enough samples.

Key options (all optional):

| Option | Default | Effect |
| --- | --- | --- |
| `budget.go.monthlyUsd` | `10` | Plan monthly allowance used to localize Go percent (Go Plus = `40`) |
| `budget.go.softPercent` / `hardPercent` | `70` / `90` | Downgrade premium models at soft; block non-critical Go at hard |
| `budget.go.taskSharePercent` / `criticalTaskSharePercent` | `15` / `25` | Maximum Go share one task may consume |
| `budget.chatgpt.softPercent` / `hardPercent` | `70` / `90` | Same for observed ChatGPT windows |
| `budget.context.compactAfterTokens` / `compactShare` | `100000` / `0.55` | Adaptive compaction threshold |
| `budget.context.maxToolOutputChars` | `20000` | Trim larger shell outputs |
| `budget.context.maxRepeatedToolCalls` | `2` | Block repeated identical read/search calls after this many before an edit |
| `budget.taskExpensiveSteps` | `8` | Maximum premium-model steps in one task |
| `budget.cooldownMs` | `60000` | Default persisted cooldown after provider failures |
| `googleFree.enabled` | `false` | Enable direct Google Free routing |
| `googleFree.connection` | none | Required stored Gemini API-key connection ID |
| `googleFree.billingDisabledVerifiedUntil` | none | Required future ISO UTC attestation that billing is disabled |
| `googleFree.requestLimits` | see example | Per-model daily request caps |

**No extra paid usage is enabled by the plugin.** It never changes billing settings and never allows direct paid API providers. Check that Go **Use balance** and auto-recharge are configured as you intend: the plugin detects balance overage from responses and pauses Go afterward, but it cannot prevent a provider-side setting change.

## Google Free capacity lane

Only six verified models are eligible:

| Model | Default daily cap | Typical role |
| --- | ---: | --- |
| `google/gemini-helium#high` | 5 | Complex reasoning |
| `google/gemini-4-hydrogen#high` | 10 | Critical / high-risk decisions |
| `google/gemini-3.8-flash#medium` | 15 | Engineering, planning, debugging |
| `google/gemini-3.6-flash#medium` | 15 | Verification and secondary engineering |
| `google/gemini-3.5-flash-lite#low` | 100 | Routine, exploration, overflow |
| `google/gemini-3.1-flash-lite#low` | 100 | Last-resort low-cost work |

Carbon, Neon, Pro, Deep Research, `*-latest` aliases, image/video generation, and all other Google models remain ineligible. The exact Interactions endpoint is allowlisted; query-string API keys and other paths are rejected. `googleFree.requestLimits` keys are model bases without reasoning variants (for example, `google/gemini-3.8-flash`, not `google/gemini-3.8-flash#medium`). Critical tasks may use up to 75% of a model's daily cap before task-share fallback; ordinary tasks use `googleFree.taskSharePercent`.

`/routing free` means **no paid usage**: OpenCode Free plus eligible Google Free, but not Go or ChatGPT. Google is not used for auxiliary compaction/summary/title requests. The billing attestation expires automatically; renew it only after rechecking that the Google project has no billing enabled.

Google’s free tier may use submitted content to improve its products. The plugin does not add project-level privacy classifications; use OpenCode Free, Go, or another configuration for work that must remain confidential.

## Adaptive execution and escalation

- **Task boundaries:** each new prompt classifies the task. Short continuations keep an unfinished task's route state.
- **Within a task:** skill loads, automatic verification command evidence, `routing_checkpoint` phases, budget thresholds, and premium-step caps can change model and reasoning between steps without waiting for another user prompt. Successful test/build/lint commands move to the economical `verify` route; failures move to `debug`; edits resume the previous implementation task.
- **Progressive escalation:** `failed` gives one targeted retry at the same tier, then escalates. `blocked` / `review-unresolved` escalate within a bounded budget. `reassess` records a phase change. `handoff` requests an OpenCode native compaction checkpoint and can reroute to the next phase's economical route.
- **Return to economical routes:** `passed` completes the task and the next task starts at the cheapest capable route. Phase changes to verify/routine/explore reset the premium-step counter.
- **Context economics:** the router estimates tokens (~4 bytes/token), tracks cache hit ratios, includes cache-loss switching penalties, blocks duplicate reads/searches and duplicate skill loads until an edit, trims oversized shell output, and requests native compaction when context crosses the configured threshold.
- **Fallback:** native retry tries up to three model changes without resubmitting prompts or replaying a step after a tool starts. Cooldowns persist. Free-tier 429s try other free-tier models before subscriptions.
- **Manual overrides:** selecting another eligible model/effort or `/routing pin` keeps that model. `/routing manual` keeps the session's selected model; `/routing free` uses only OpenCode Free and verified Google Free.

## Commands

| Command | Effect |
| --- | --- |
| `/routing status` | Show profile, selection, pin state, ChatGPT OAuth eligibility, and compact Go/ChatGPT/Google usage. |
| `/routing models` | List eligible models for this profile and these connections. |
| `/routing usage` | Show Go/ChatGPT windows, Google per-model daily counts/caps/resets, learned rates, and outcomes. |
| `/routing auto` | Enable automatic routing and clear this session's pin. |
| `/routing free` | Use only OpenCode Free plus verified Google Free; clear this session's pin. |
| `/routing manual` | Keep the session's selected eligible model and variant. |
| `/routing pin` | Keep the current model for this session. |

## Observability

`routing.jsonl` in `stateDirectory` contains structured metadata: route decisions (model, reasoning variant, task, reason, estimate, score components, skipped models/reasons, budget snapshot), auto-reroutes, checkpoints, provider failures, response usage, context trims/compactions, execution usage/cost/cache ratio, handoffs, and idle totals. Billing class includes `google-free`. Logs exclude prompts, repository content, response bodies, credentials, and free-form justifications.

## Verified, estimated, and unavailable data

- **Verified through OpenCode 2.6.4 APIs and source:** hook shapes, `experimental.step`, native compaction, step/compaction/idle events, token/cost usage, model/variant metadata, and endpoint/credential guards.
- **Verified from documented response fields:** Go allowance/billing/cost fields; Google model availability and official free-tier pricing; exact OpenAI/Google/OpenCode transport paths.
- **Estimated locally:** Go windows without authoritative meters, ChatGPT token totals without headers, Google per-model daily counts, catalog cost proxies before allowance samples exist, and outcome adjustment before enough task samples exist.
- **Unavailable through the 2.6.4 Promise plugin context:** server `UsageLimits`; feature-detected when exposed, otherwise local accounting is used. Google remaining free-tier requests have no OpenCode API; local counts are the best available estimate.

## Model visibility, privacy, and troubleshooting

- **Settings keeps the full catalog.** The plugin does not hide models/providers. `/routing models` shows routing eligibility.
- **No project-level privacy approval is provided.** Eligible providers can receive the working transcript. Google Free content may be used to improve products; do not enable it for confidential work.
- **A prompt returns a generic server error:** check `/routing status`, `/routing usage`, and `blocked` audit entries. `budget-*` means a pool threshold was reached without a fallback.
- **Auxiliary requests are blocked:** summaries and compaction must run on a free OpenCode model. Titles never call a model.
- **Google never gets used:** check `/models`, the Gemini connection ID, `/routing status` attestation state, `/routing models`, the exact endpoint, and the daily caps.

## Limitations

- Routing and budget scoring are heuristic; manual selection is the override.
- Local Google counts are estimates of the project's free-tier limits, not an authoritative quota API.
- Google free-tier data terms differ from zero-retention routes.
- The plugin cannot change billing settings; it only respects your attestation and observed response metadata.
- The endpoint guard is not a sandbox for other plugins, shell commands, or applications.
- Model IDs, variants, and prices come from the live catalog; recheck after catalog updates.

## Development

`CONSTRAINTS.md` is the enforced quality bar. Read it before writing code. Repository checks:

```text
npm run check:fast   floor + secret scan
npm run check:task   fast + coverage
npm run check:full   task (CI)
npm test             plugin tests
```

```text
adaptive-routing/
  index.js             OpenCode hooks and session state
  policy.mjs           classifier, route tables, guards
  usage.mjs            ledger, windows, budget scoring, parsing helpers
  policy.test.mjs / usage.test.mjs / checkpoint.test.mjs / adaptive.test.mjs
examples/              config and AGENTS.md snippets
scripts/               diff-scoped quality gates
tasks/                 approved plan and task checklist
```

Sources checked: [OpenCode server plugins v2.6.4](https://github.com/anomalyco/opencode/tree/v2.6.4/packages/plugin/src/promise), [session events](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/schema/src/session-event.ts), [usage limits](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/schema/src/usage-limits.ts), [Console inference cost](https://opencode.ai/docs/console/api/inference/#cost), [Go usage limits](https://opencode.ai/docs/console/go/#usage-limits), [Google pricing](https://ai.google.dev/gemini-api/docs/pricing), and [Google rate limits](https://ai.google.dev/gemini-api/docs/rate-limits).

See [SECURITY.md](SECURITY.md) for vulnerability reporting. [MIT license](LICENSE).
