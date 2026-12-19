# OpenCode Model Routing Plugin

[![Tests](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Adaptive, free-first model routing for **OpenCode 2.6.4**.

This local plugin routes each request to a suitable model: zero-cost models first, a ChatGPT subscription only when the work justifies it, and hard guards around cost, privacy, and provider endpoints. It is built for long-running agent sessions where most work should stay cheap and stronger models should be selected on evidence, not habit.

The router is one plugin folder with **no dependencies, no server, and no external classifier**. Classification and routing are local; model changes use OpenCode's native session API. It is an independent project and is not affiliated with or endorsed by OpenCode.

> Tested with OpenCode 2.6.4. Model IDs and hook APIs move with the OpenCode catalog; if yours differ, update `adaptive-routing/policy.mjs` and the default pins in `opencode.json`.

## What it does

- **Classifies work locally.** Routine edits, engineering, exploration, review, complex work, architecture/security, visual work, and subagents get different routing chains. Keyword and agent heuristics only — no extra inference call.
- **Routes free-first.** DeepSeek Flash Free is the default. Other eligible free models are used when they fit the task, privacy scope, context size, and modality.
- **Uses the subscription deliberately.** ChatGPT models are reserved for work that benefits from them, or for availability fallback in `balanced` mode. `free-only` never dispatches to ChatGPT.
- **Falls back natively.** On a provider failure, OpenCode's native retry continues the same step on the next eligible model. Prompts and completed tool calls are not replayed. Cooldowns honor `Retry-After`.
- **Escalates on evidence.** The agent can call `routing_checkpoint` to record verification or request a phase/capability change. Escalation is bounded, survives a "continue" prompt, and resets to free-first for the next task.
- **Keeps a privacy boundary.** Restricted is the default. A project can be approved for non-confidential work, but only new sessions inherit that approval. Existing sessions are never widened.
- **Guards the transport.** Only exact approved endpoints are allowed. ChatGPT requests must use the pinned OAuth connection and bearer token. Gemini requests must use the pinned API key.
- **Protects auxiliary quota.** Titles are fixed, warming is off, and summary/compaction run on a free model. ChatGPT cannot be used for auxiliary inference.
- **Writes an audit trail.** Routes, executions, failures, blocked requests, and checkpoints are appended to a JSONL file. Prompts and free-form checkpoint justifications are not logged.

## Design principles

- **Native hooks, no proxy.** The plugin uses OpenCode's session, model, tool, and transport hooks. There is no gateway process, extra network hop, or second model call for classification.
- **Policy is pure and testable.** Routing chains and guard predicates live in `policy.mjs`; `index.js` only wires them to hooks and session state.
- **Fail closed.** Unknown models, unpinned credentials, unexpected endpoints, and unapproved privacy scopes are rejected instead of silently downgraded.
- **Evidence over habit.** Free models handle routine work; escalation requires a checkpoint, a failure, or an availability event, and is bounded per task.
- **No replay.** Native retry resumes the same step, so completed prompts and tool calls are not replayed on a fallback model.
- **Metadata-only audit.** `routing.jsonl` records what was routed and why in category terms, not prompt content.

## Repository layout

```text
adaptive-routing/
  index.js            OpenCode hook wiring and session state
  policy.mjs          Pure routing, privacy, and transport rules
  package.json        Local package metadata and test script
  policy.test.mjs     Policy tests
  checkpoint.test.mjs Checkpoint/escalation integration test
examples/
  opencode.json       Configuration template to merge into your OpenCode config
  AGENTS.md           Routing instructions to merge into AGENTS.md
.github/workflows/
  test.yml            CI: runs the test suite on Node.js 22 and 24
LICENSE               MIT license
SECURITY.md           Vulnerability reporting and security model
```

`policy.mjs` holds the decisions and is independently unit-tested. `index.js` connects those decisions to OpenCode's native lifecycle hooks and session state. That is the whole architecture.

## Requirements

- OpenCode **2.6.4** (the version this plugin was built and tested against).
- The free models that appear in your OpenCode model list. The router permits a model only when its listed price is $0 and no active `opencode` provider connection is present.
- Optional: a ChatGPT OAuth connection for subscription models.
- Optional: a Gemini API key for Google models, plus a free-tier attestation (see below).
- Node.js 22 or newer to run the tests. The plugin itself runs inside OpenCode.

## Install

OpenCode loads plugins from its **configuration folder** (`~/.config/opencode`), not from wherever you cloned this repository. You must copy the `adaptive-routing` folder into that folder and point `opencode.json` at it.

**Short version:**

1. Copy `adaptive-routing/` from this repository to `~/.config/opencode/adaptive-routing/`.
2. Add the plugin entry to `~/.config/opencode/opencode.json`.
3. Add the agent instructions to `AGENTS.md`.
4. Reload OpenCode and run `/routing status`.

### Where everything goes

| Item | Location |
| --- | --- |
| Plugin folder (required) | `C:\Users\<you>\.config\opencode\adaptive-routing\` on Windows; `~/.config/opencode/adaptive-routing/` on macOS/Linux |
| OpenCode config (required) | `C:\Users\<you>\.config\opencode\opencode.json` on Windows; `~/.config/opencode/opencode.json` on macOS/Linux |
| Agent instructions (recommended) | `C:\Users\<you>\.config\opencode\AGENTS.md` or a project's `AGENTS.md` |
| Audit log (created automatically) | `routing.jsonl` inside the `stateDirectory` you choose in `opencode.json` |
| This repository | Anywhere. OpenCode does not load it directly. |

On Windows the folder is `C:\Users\<you>\.config\opencode` — **not** `%APPDATA%`. To confirm the exact folder OpenCode uses, run `opencode debug paths` and read the `config` line. If `opencode` is not recognized on Windows because it is not on `PATH`, use:

```powershell
$cli = (Get-Process opencode-cli | Select-Object -First 1).Path
& $cli debug paths
```

After installation, the relevant files should look like this:

```text
C:\Users\<you>\.config\opencode\
  opencode.json
  AGENTS.md
  adaptive-routing\
    index.js
    policy.mjs
    package.json
    policy.test.mjs
    checkpoint.test.mjs
```

Do not copy the whole repository into the configuration folder. Only `adaptive-routing/` goes there; `examples/` and this README stay in the repository.

### 1. Copy the plugin folder into the configuration folder

Run these commands from the root of this repository (the folder containing this README).

**Windows (PowerShell)**

```powershell
$config = "$env:USERPROFILE\.config\opencode"
New-Item -ItemType Directory -Force $config | Out-Null
Copy-Item -Recurse -Force .\adaptive-routing $config
New-Item -ItemType Directory -Force "$env:USERPROFILE\.local\state\opencode" | Out-Null
Test-Path "$config\adaptive-routing\index.js"   # should print True
```

**macOS / Linux**

```bash
mkdir -p ~/.config/opencode ~/.local/state/opencode
cp -R adaptive-routing ~/.config/opencode/
test -f ~/.config/opencode/adaptive-routing/index.js && echo OK
```

This copies the plugin to `~/.config/opencode/adaptive-routing`. There is no `npm install` step; the plugin has no dependencies.

### 2. Add the plugin entry to `opencode.json`

Edit `~/.config/opencode/opencode.json` (Windows: `C:\Users\<you>\.config\opencode\opencode.json`).

- If the file already exists, add the object below to its existing `"plugins"` array. Do not replace the whole file.
- If the file does not exist, copy [`examples/opencode.json`](examples/opencode.json) to `opencode.json`, then edit the values described below.

Required entry:

```json
{
  "plugins": [
    {
      "package": "./adaptive-routing",
      "options": {
        "stateDirectory": "C:\\Users\\YOUR_NAME\\.local\\state\\opencode"
      }
    }
  ]
}
```

- `"package": "./adaptive-routing"` is relative to `opencode.json`. Because step 1 copied the folder into the configuration folder, this points to `~/.config/opencode/adaptive-routing`. Do not put the repository path here.
- `stateDirectory` is required. It is the absolute path of a folder where the plugin can write `routing.jsonl`. The folder must already exist (step 1 creates it). `~` is not expanded; on macOS or Linux use a path such as `/Users/you/.local/state/opencode`.
- `examples/opencode.json` also includes optional ChatGPT and Google credentials plus model-pin, warming, subagent, and provider/tool settings. If you copy the example, replace or delete its placeholder credential values. An unmatched placeholder simply leaves that provider disabled.

Plugin options:

| Option | Required | Meaning |
| --- | --- | --- |
| `stateDirectory` | Yes | Absolute path for `routing.jsonl`. The directory must exist. |
| `chatGPTCredential` | No | Connection ID of the OpenAI **OAuth** connection. Omit to disable ChatGPT routing. |
| `googleFreeCredential` | No | Connection ID of the Gemini **API key** connection. Omit to disable Google routing. |
| `googleFreeVerifiedUntil` | No | ISO UTC date, at most 30 days ahead, attesting that the pinned key's project is on the free tier. Omit to keep Gemini disabled. |

Find connection IDs with:

```powershell
opencode auth list --format json
```

Use the `connections[].id` where `type` is `credential`:

- under `"id": "openai"`, the connection with `"method": "oauth"` (Sign in with ChatGPT);
- under `"id": "google"`, the connection with `"method": "key"`.

If `opencode` is not on `PATH` on Windows, use the executable path:

```powershell
$cli = (Get-Process opencode-cli | Select-Object -First 1).Path
& $cli auth list --format json
```

The example also pins summary, title, compaction, and explore to DeepSeek Free `low`, disables warming, limits subagent depth, and denies providers/tools outside this setup. Merge what you need; the router filters its own model allowlist regardless.

### 3. Add the agent instructions to `AGENTS.md`

Merge [`examples/AGENTS.md`](examples/AGENTS.md) into `AGENTS.md` in one of these places:

- **Global:** `~/.config/opencode/AGENTS.md` (Windows: `C:\Users\<you>\.config\opencode\AGENTS.md`). If this file does not exist, copy `examples/AGENTS.md` there.
- **Per project:** `AGENTS.md` at the root of the project you use with OpenCode.

Keep any existing instructions and append the routing instructions.

This step matters: the router can only reassess or escalate when the agent calls `routing_checkpoint`. The instruction tells the agent when and how to do that. It also states the privacy rule that only a human can approve non-confidential project routing.

### 4. Reload and verify

Reload OpenCode (`/reload` inside OpenCode, or restart the app), then run this inside a session:

```text
/routing status
```

You should see the active profile, project/session privacy, selected model, and whether the Gemini free-project check is current. Send a short prompt and confirm the model in the session metadata and in the audit log.

## First checks

```text
/routing status
```

If you kept the suggested `stateDirectory`, the audit log is at `C:\Users\<you>\.local\state\opencode\routing.jsonl` (macOS/Linux: `~/.local/state/opencode/routing.jsonl`). Otherwise look in the `stateDirectory` you put in `opencode.json`.

```powershell
Get-Content "$env:USERPROFILE\.local\state\opencode\routing.jsonl" -Tail 5
```

Run the test suite from the installed copy in the configuration folder:

```powershell
cd "$env:USERPROFILE\.config\opencode\adaptive-routing"
npm test
```

Or, from the root of this repository:

```powershell
cd adaptive-routing
npm test
```

All 11 tests should pass. They cover classification, cost/privacy guards, endpoint pinning, fallback ordering, escalation, context limits, and checkpoint progression. GitHub Actions runs the same suite on Node.js 22 and 24 via [`.github/workflows/test.yml`](.github/workflows/test.yml).

## Commands

| Command | Effect |
| --- | --- |
| `/routing status` | Show profile, project and session privacy, current model, pin state, and Gemini gate. |
| `/routing balanced` | Free-first routing. Subscription models may be used for justified work or eligible fallback. |
| `/routing free-only` | Never dispatch to ChatGPT. An incompatible manual selection is blocked. |
| `/routing manual` | Keep the selected model and variant. Cost, privacy, and credential guards still apply. |
| `/routing pin` | Pin the current selection for this session, including a default that produced no selection event. |
| `/routing auto` | Clear this session's pin. A global `manual` profile returns to `balanced`. |
| `/routing privacy approve` | Approve **new** sessions in this project for non-confidential processing. |
| `/routing privacy restrict` | Revoke project approval, including for open sessions. |
| `/routing private` | Restrict the current session. |

Model and reasoning changes made with `/models` or the CLI (`--model provider/model#variant`) are preserved. A new task returns to free-first routing.

## Routing policy

| Work | First choice | Then |
| --- | --- | --- |
| Routine edits | DeepSeek Free `low` | Gemini 3.5 Flash Lite `low`, MiMo Free |
| Engineering | DeepSeek Free `high` | MiMo Free, Gemini Helium `low`, Gemini 3.8 Flash `medium` |
| Exploration | Nemotron Lightning Free | Gemini 3.5 Flash Lite `low`, DeepSeek Free `low` |
| Focused fixes | DeepSeek Free `low` | Gemini Helium `low`, MiMo Free |
| Complex work | Sol `medium` | Gemini 4 Hydrogen `medium`, Gemini 3.8 Flash `high` |
| Architecture / security | Sol `high` | Astra `high` |
| Review | Gemini 4 Hydrogen `high` | DeepSeek Free `high`, MiMo Free, Sol `medium` |
| Visual / multimodal | Gemini 3.8 Flash `medium` | Gemini 4 Hydrogen `high` |
| Subscription fallback | Luna `low` for routine/explore | Sol `low` for focused; Sol `medium` for engineering; Astra for exceptional work |

`free-only` removes every ChatGPT route. Review also excludes model families that already implemented the work, so a review is not performed by the same family that wrote the code. If no eligible model remains, the router returns a blocker instead of silently weakening the rule.

These are capability choices, not a claim about relative subscription quota consumption. Free promotions and model names can change; recheck the catalog before relying on them.

## How a request flows

```text
prompt hook
  → classify task locally
  → build an ordered candidate chain
  → filter by allowlist, credentials, privacy, context, media, cooldown
  → native switchModel if the target differs
  → record the route

model.request / http.request
  → re-check the model, profile, credential, and exact endpoint

retry hook
  → mark the failed provider/model on cooldown
  → pick the next eligible model
  → let native retry continue the same step (no prompt or tool replay)

routing_checkpoint
  → record passed/failed/blocked/review-unresolved
  → or reassess phase/reason and escalate within a bounded budget
```

Restricted sessions cannot use models whose free tier involves public-data or trial terms (Gemini, MiMo, Nemotron). Approved non-confidential sessions can. DeepSeek Flash Free remains the default in both cases.

## Privacy and cost

- **Restricted is the default.** The plugin cannot inspect or classify every sensitive string, file, or attachment. Treat the session boundary as a policy boundary, not a data-loss-prevention product.
- **Approval applies to the whole context.** Prompts, history, instructions, attachments, files, tool output, and delegated context are all disclosed to the provider. Public repository visibility is not enough. Approve only after a human has vetted the work.
- **Approval is not retroactive.** Sessions created before approval stay restricted. Start a fresh session with a vetted handoff. `/routing private` restricts the current session.
- **ChatGPT Plus is not a zero-retention service.** Check ChatGPT Data Controls and your institutional requirements before sending restricted work. Use `free-only` when subscription processing is unsuitable.
- **Gemini is disabled by default.** The plugin requires both a pinned key and `googleFreeVerifiedUntil`. Verify in [AI Studio Projects](https://aistudio.google.com/projects) that the key's project shows **Free / Set up billing**, then set an ISO UTC expiry no more than 30 days ahead. Recheck before renewing; remove the setting if billing or the key changes. This is a time-limited human attestation, not a Cloud Billing lookup.
- **Free does not mean unlimited.** Provider rate limits, cooldowns, and free-tier changes still apply. The router backs off and reports a blocker rather than retrying forever.

Sources: [OpenCode free-model pricing and privacy](https://opencode.ai/docs/console/models#free-models), [Gemini billing](https://ai.google.dev/gemini-api/docs/billing#verify-billing), [Gemini unpaid data terms](https://ai.google.dev/gemini-api/terms#unpaid-services), [ChatGPT Data Controls](https://help.openai.com/en/articles/7730893-data-controls-in-chatgpt).

## Audit log

`routing.jsonl` lives in `stateDirectory` and rotates to `routing.jsonl.1` when it exceeds 1 MB. Records include timestamp, session ID, event, task, model, billing class, reason category, status, tokens, and reported cost. They do not include prompts, credential values, or checkpoint justifications.

Useful events: `route`, `execution`, `provider-failure`, `blocked`, `verification`, `session-idle`.

## Troubleshooting

- **The `/routing` command is missing.** OpenCode did not load the plugin. Confirm `adaptive-routing\index.js` exists in the configuration folder, `"package"` is `"./adaptive-routing"`, `opencode.json` is valid JSON, and `stateDirectory` exists. Then reload or restart OpenCode.
- **A prompt is rejected with a generic server error.** OpenCode 2.6.4 does not always surface the hook's rejection text to every client. Run `/routing status` and check the latest `blocked` record in `routing.jsonl`.
- **A model is never selected.** Check the profile, project/session privacy, the connection ID in `opencode.json`, the provider connection, and the estimated context size. Zero-cost `opencode` routes require a zero catalog cost and no active `opencode` provider connection. `/routing status` reports whether the current selection is admissible.
- **No suitable model.** The task may require a capability or privacy scope that the active profile cannot satisfy. Switch profile, start an approved non-confidential session, or accept the blocker.
- **Gemini still disabled.** Both the pinned key and a valid `googleFreeVerifiedUntil` are required. An expired or future-dated attestation fails closed.
- **A manual choice is blocked.** In `free-only`, a ChatGPT selection is invalid. In a restricted session, a public-only model is invalid. Select a permitted model or use `/routing auto`.

## Update, disable, and remove

- **Update:** from the root of this repository, run the copy command from step 1 again. It overwrites the files in `~/.config/opencode/adaptive-routing`. Then run `npm test` there and `/reload`. Recheck model IDs and free-tier terms when the OpenCode catalog changes.
- **Temporarily disable:** remove the plugin entry from `opencode.json` and reload. The model, credential, privacy, and endpoint guards are inactive while disabled; use an explicit free model until it is restored.
- **Remove:** delete the plugin entry from `opencode.json`, delete the `adaptive-routing` folder from the configuration folder (Windows: `C:\Users\<you>\.config\opencode\adaptive-routing`), and reload. The audit log is separate and can be deleted independently.

## Limitations

- Reassessment depends on the agent following `AGENTS.md`. The router does not run an LLM classifier or force a checkpoint.
- Classification is heuristic. Ambiguous prompts may land in a lower or higher tier than a human would choose; `/routing pin` and manual selection are the escape hatch.
- The privacy guard is session-level. It does not scan files or classify content.
- The endpoint guard covers this plugin's model requests. It is not a sandbox for other plugins, direct shell/network calls, or other applications.
- Model IDs, variants, and free-tier availability are tied to the OpenCode catalog and provider terms at install time.

## Contributing

Issues and pull requests are welcome. Run `npm test` from `adaptive-routing` before submitting. Keep routing decisions in `policy.mjs`, hook wiring in `index.js`, and do not include real credentials, prompts, or audit logs.

## Security

Please report vulnerabilities privately. See [`SECURITY.md`](SECURITY.md) for the reporting channel and the plugin's security model.

## License

[MIT](LICENSE) © 2026 Hector Fraire Sanchez.
