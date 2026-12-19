# OpenCode Model Routing Plugin

[![Tests](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Adaptive model routing for **OpenCode 2.6.4**. It picks the cheapest model that should handle the task, then steps up only when the task or the evidence needs more. Routine work stays free. Ordinary engineering starts on a medium-effort OpenCode Go model when available. If a quota or outage makes a route unavailable, the router switches providers. It is one local plugin with no runtime dependencies or extra classification requests.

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

The config folder should contain `opencode.json` and `adaptive-routing/index.js` (alongside `policy.mjs` and `package.json` inside `adaptive-routing/`). No `npm install` is needed.

### 2. Add the config

Open `opencode.json` (or `opencode.jsonc` if that is what you use) **in the OpenCode config folder**. From [`examples/opencode.json`](examples/opencode.json):

- **Existing config:** add the `./adaptive-routing` entry to `plugins`. Add the free `summary` and `compaction` model settings under `agents`, keeping the rest of your agent configuration. Use `"warming": false` to avoid warming requests.
- **New config:** copy the example to `opencode.json` in the config folder.
- **Both:** set `stateDirectory` to the full path to the writable directory created in step 1. Use double backslashes in a Windows JSON path, or forward slashes such as `C:/Users/your-name/.local/state/opencode`. On macOS/Linux use an absolute path; `~` is not expanded here.

`"package": "./adaptive-routing"` means “load the folder next to this config file.” The old wildcard provider-deny policy is unnecessary and can hide providers. If upgrading, remove the old **plugin-specific** policies and Google options; keep any unrelated policies you rely on. Keep `chatGPTCredential` out of any config you commit.

### 3. Connect providers and add the workflow instructions

- **OpenCode Go:** sign in with the OpenCode account that has Go and check that `opencode-go` models appear in `/models`. The router uses your existing OpenCode connection. No Go key or organization ID belongs in the plugin config.
- **Optional ChatGPT:** use **Sign in with ChatGPT** in OpenCode. Run `opencode auth list --format json`; under `openai`, copy the stored OAuth connection's `id` into `chatGPTCredential` in the plugin entry. Remove this option if you do not use ChatGPT. A direct OpenAI API key, including one loaded from a project's environment, is not used by the router.
- **Skills:** append [`examples/AGENTS.md`](examples/AGENTS.md) to the `AGENTS.md` in your OpenCode config folder or to a project's `AGENTS.md`. Keep your existing skill instructions.

If the Windows desktop app is running and `opencode` is not on `PATH`, get the CLI with `$cli = (Get-Process opencode-cli | Select-Object -First 1).Path`, then run `& $cli debug paths` or `& $cli auth list --format json`.

### 4. Verify

Run `/reload` in OpenCode, then `/routing status`. It should report `auto` for a new installation. `/routing models` lists models that pass the current profile and connection checks. Send a short prompt and check `routing.jsonl` in your state directory for the selected and executed models.

## How models are chosen

| Work | Default route in `auto` when available |
| --- | --- |
| Typos, small edits, exploration, final verification | DeepSeek Flash Free or Nemotron Lightning Free; lightweight Go fallbacks such as Hy4 Flash |
| Implementation, planning, debugging | Qwen 3.8 Flash `medium` on Go; DeepSeek V4.1 Flash `high` or GLM 5.3 Flash for alternatives |
| General subagent work | Claude Haiku 5.5 `medium` on Go; Qwen 3.8 Flash `medium` as an alternative |
| Complex implementation | DeepSeek V4.1 Flash `high` on Go; escalation can use DeepSeek V4 Pro, GLM 5.4, Qwen4 Max, or Kimi K3.1 Pro |
| Architecture, data integrity, security-sensitive changes | GLM 5.4 `high` or Qwen4 Max `high` on Go; ChatGPT Sol `high` or Astra `high` on escalation or availability fallback |
| Independent review | Start with an eligible inexpensive model from a different implementation family; use Haiku `high`, GLM 5.4, or stronger alternatives when needed |
| Images, PDF, audio, or video | Filter for the actual attachment types; try eligible free models before Go options such as Haiku, MiMo, or Gemini Argon **through Go** |

The table describes task and capability tiers, not a universal quality benchmark or real-time price comparison. Actual selection also depends on context size, attachments, available variants, credentials, and cooldowns. Luna handles lightweight ChatGPT fallback; Sol handles complex fallback, and Astra is reserved for exceptional work. Direct Gemini and other models outside the curated list are off for this plugin.

For usage limits and temporary failures, the router tries up to three model changes in the same native retry flow. A shared Go quota cooldown skips the Go pool rather than spending retries on other models that draw from the same allowance. The router respects `Retry-After`, never resubmits prompts or replays work itself, and stops automatic retry if a tool has already started in that step. If every eligible route is unavailable, it reports a blocker. Go may spend workspace balance if **Use balance** is enabled in the [Go subscription settings](https://opencode.ai/docs/console/go#usage-beyond-limits); the plugin does not change billing settings.

## Engineering skills and Model Roles

The router uses the request, the current agent, attachments, explicitly selected skills, and recognized skill IDs loaded during the task. For example, loading `debugging-and-error-recovery` can move work to debugging, and `code-review-and-quality` can move it to independent review. Unknown skills still work: the agent can use `routing_checkpoint` to describe any phase change, including when one skill spans several phases. A skill load cannot override a manual selection or pin. The plugin never installs or replaces your skills.

`routing_checkpoint` is the agent's way to tell the router what happened:

| Outcome | Use it when |
| --- | --- |
| `passed` | Final verification passed. The next task returns to the cheapest route. |
| `failed` | A check failed. The agent gets one targeted retry at the same tier, then the router may escalate. |
| `blocked` / `review-unresolved` | The work cannot continue or review found unresolved issues. The router escalates within a bounded budget. |
| `reassess` | The work changed phase. Supply a `phase`, a `reason`, and a short `justification`. |

Desktop **Settings → Model Roles** sets *fixed defaults* for subagents and title generation. Leave **General** and **Explore** on their inherited/default settings to let the router adapt their models to the task. An explicit subagent role model is honored when eligible. The example config uses free models for summaries and compaction; titles are fixed by the plugin without spending inference quota.

## Commands

| Command | Effect |
| --- | --- |
| `/routing status` | Show the profile, session model, whether it is pinned, and whether ChatGPT OAuth is eligible. |
| `/routing models` | List eligible models for this profile and these connections. |
| `/routing auto` | Enable automatic routing and clear this session's pin. |
| `/routing free` | Use only zero-priced `opencode` catalog routes, with no Go or ChatGPT usage; clear this session's pin. |
| `/routing manual` | Keep the session's selected eligible model and variant. |
| `/routing pin` | Keep the current model for this session, even if selecting it produced no model-switch event. |

Selecting another eligible model or effort explicitly overrides routing for that session. Use `/routing auto` to resume. The `auto`, `free`, and `manual` profiles are global; `pin` applies to the current session.

## Model visibility, privacy, and troubleshooting

- **Settings keeps the full catalog.** The plugin does not delete or hide models or providers, or change Desktop's picker switches. An unused model is off for routing and dispatch even if it is still listed in Settings. To hide it from the Desktop picker while keeping its Settings row, turn off its switch under **Settings → Models**. These switches are a Desktop display preference; `/routing models` shows routing eligibility.
- **Project-level privacy approval was removed.** An eligible provider can receive the working transcript, including attachments and prior tool output. Check your project's data-handling requirements and [provider terms](https://opencode.ai/docs/console/go#privacy) before routing sensitive work. To use a separate direct API configuration without this plugin, disable it in that project's config with `"plugins": ["-adaptive-model-routing"]`.
- **A prompt returns a generic server error:** check `/routing status` and the `blocked` entries in the audit log. Choose an eligible model, or run `/routing auto` if an old selection is pinned.
- **Auxiliary requests are blocked:** summaries and compaction must run on a free model. Set `agents.summary` and `agents.compaction` to a free model as in the example. Titles never call a model while this plugin is active.
- **A provider never gets used:** check `/models`, the active connection, `/routing models`, and any existing policies or native agent model overrides. Go's workspace limits and model-specific restrictions still apply.
- **Update:** repeat step 1 and `/reload`. **Remove:** remove the plugin entry from `opencode.json`, remove the copied `adaptive-routing` folder, and `/reload`.

## Limitations

- Routing is heuristic. A prompt can land in a lower or higher tier than a person would choose; `/routing pin` and manual selection are the override.
- A model switch sends the working transcript to the next provider. Check your project's data-handling requirements.
- The endpoint guard covers this plugin's model requests. It is not a sandbox for other plugins, direct shell or network calls, or other applications.
- Model IDs, variants, and prices come from the live OpenCode catalog. Recheck them after catalog updates.

## Development

`adaptive-routing/policy.mjs` holds the task classifier, route tables, and guard rules. `adaptive-routing/index.js` uses [OpenCode's native hooks](https://opencode.ai/docs/build/plugins/server) for session switching, retry, skill loads, and metadata-only audit logging. The audit records model, decision category, and reported usage; it does not include prompts, secrets, or free-form checkpoint justifications.

```text
adaptive-routing/
  index.js             OpenCode hooks and session state
  policy.mjs           Task classifier, route tables, guards
  policy.test.mjs      Policy unit tests
  checkpoint.test.mjs  Checkpoint, escalation, and fallback tests
examples/              Config and AGENTS.md snippets
```

Run `npm test` from `adaptive-routing/` with Node.js 22 or newer. [GitHub Actions](.github/workflows/test.yml) runs the same suite on Node.js 22 and 24.

See [SECURITY.md](SECURITY.md) for vulnerability reporting. [MIT license](LICENSE).
