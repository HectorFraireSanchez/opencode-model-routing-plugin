# OpenCode adaptive routing

A small local plugin for **OpenCode 2.6.4** that routes each request to a suitable model: zero-cost models first, a ChatGPT subscription only when the work justifies it, and hard guards around cost, privacy, and network endpoints.

The router is a single OpenCode plugin folder. It has no server, no external classifier, and no runtime dependencies. Classification and routing are local; model changes use OpenCode's native session API.

> Model IDs and hook APIs in this repository are the ones used by OpenCode 2.6.4 in December 2026. If the catalog changes, update `adaptive-routing/policy.mjs` and the default pins in `opencode.json`.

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

## Files

```text
adaptive-routing/
  index.js            OpenCode hook wiring and session state
  policy.mjs          Pure routing, privacy, and transport rules
  package.json        Local package metadata and test script
  policy.test.mjs     Policy tests
  checkpoint.test.mjs Checkpoint/escalation integration test
examples/
  opencode.json       Configuration template
  AGENTS.md           Routing instructions for the agent
```

`policy.mjs` holds the decisions; `index.js` connects them to OpenCode hooks. That is the whole architecture.

## Requirements

- OpenCode **2.6.4** (the version this plugin was built and tested against).
- Zero-cost models from the `opencode` provider in your OpenCode catalog. The router permits them only when their catalog cost is zero and no active `opencode` provider connection is present.
- Optional: a ChatGPT OAuth connection for subscription models.
- Optional: a Gemini API key for Google models, plus a free-tier attestation (see below).
- Node.js 22 or newer to run the tests. The plugin itself runs inside OpenCode.

## Install

### 1. Copy the plugin

The plugin is loaded from the OpenCode configuration directory, not from this repository.

**Windows (PowerShell)**

```powershell
$config = "$env:USERPROFILE\.config\opencode"
New-Item -ItemType Directory -Force $config | Out-Null
Copy-Item -Recurse -Force .\adaptive-routing $config
New-Item -ItemType Directory -Force "$env:USERPROFILE\.local\state\opencode" | Out-Null
```

**macOS / Linux**

```bash
mkdir -p ~/.config/opencode ~/.local/state/opencode
cp -R adaptive-routing ~/.config/opencode/
```

### 2. Configure OpenCode

Merge the routing entry from [`examples/opencode.json`](examples/opencode.json) into your global `opencode.json` (normally `~/.config/opencode/opencode.json`). If you do not have one, copy the example and edit it.

The required part is the plugin entry:

```json
{
  "plugins": [
    {
      "package": "./adaptive-routing",
      "options": {
        "stateDirectory": "C:\\Users\\YOUR_NAME\\.local\\state\\opencode",
        "chatGPTCredential": "cred_REPLACE_WITH_OPENAI_OAUTH_CONNECTION_ID",
        "googleFreeCredential": "cred_REPLACE_WITH_GOOGLE_KEY_CONNECTION_ID"
      }
    }
  ]
}
```

`./adaptive-routing` is resolved relative to the configuration file. Keep the folder next to `opencode.json`.

`stateDirectory` must be an absolute path the server can write to; `~` is not expanded. On macOS or Linux use a POSIX path such as `/Users/you/.local/state/opencode`.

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

If `opencode` is not on `PATH` on Windows, get the executable with `(Get-Process opencode-cli).Path` and invoke it with `&`.

The example also pins summary, title, compaction, and explore to DeepSeek Free `low`, disables warming, limits subagent depth, and denies providers/tools outside this setup. Merge what you need; the router filters its own model allowlist regardless.

### 3. Add the agent instructions

Merge [`examples/AGENTS.md`](examples/AGENTS.md) into your global `AGENTS.md` or a project `AGENTS.md`.

This step matters: the router can only reassess or escalate when the agent calls `routing_checkpoint`. The instruction tells the agent when and how to do that. It also states the privacy rule that only a human can approve non-confidential project routing.

### 4. Reload and verify

Reload OpenCode (`/reload`) or restart it, then run:

```text
/routing status
```

You should see the active profile, project/session privacy, selected model, and whether the Gemini free-project check is current. Send a short prompt and confirm the model in the session metadata and in the audit log.

## First checks

```text
/routing status
```

```powershell
Get-Content "$env:USERPROFILE\.local\state\opencode\routing.jsonl" -Tail 5
```

Run the test suite from the installed folder or this repository:

```powershell
cd adaptive-routing
npm test
```

All 11 tests should pass. They cover classification, cost/privacy guards, endpoint pinning, fallback ordering, escalation, context limits, and checkpoint progression.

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

- **A prompt is rejected with a generic server error.** OpenCode 2.6.4 does not always surface the hook's rejection text to every client. Run `/routing status` and check the latest `blocked` record in `routing.jsonl`.
- **A model is never selected.** Check the profile, project/session privacy, the connection ID in `opencode.json`, the provider connection, and the estimated context size. Zero-cost `opencode` routes require a zero catalog cost and no active `opencode` provider connection. `/routing status` reports whether the current selection is admissible.
- **No suitable model.** The task may require a capability or privacy scope that the active profile cannot satisfy. Switch profile, start an approved non-confidential session, or accept the blocker.
- **Gemini still disabled.** Both the pinned key and a valid `googleFreeVerifiedUntil` are required. An expired or future-dated attestation fails closed.
- **A manual choice is blocked.** In `free-only`, a ChatGPT selection is invalid. In a restricted session, a public-only model is invalid. Select a permitted model or use `/routing auto`.

## Update, disable, and remove

- **Update:** replace the `adaptive-routing` folder, run `npm test`, then `/reload`. Recheck model IDs and free-tier terms when the OpenCode catalog changes.
- **Temporarily disable:** remove the plugin entry from `opencode.json` and reload. The model, credential, privacy, and endpoint guards are inactive while disabled; use an explicit free model until it is restored.
- **Remove:** delete the plugin entry and the `adaptive-routing` folder. The audit log is separate and can be deleted independently.

## Limitations

- Reassessment depends on the agent following `AGENTS.md`. The router does not run an LLM classifier or force a checkpoint.
- Classification is heuristic. Ambiguous prompts may land in a lower or higher tier than a human would choose; `/routing pin` and manual selection are the escape hatch.
- The privacy guard is session-level. It does not scan files or classify content.
- The endpoint guard covers this plugin's model requests. It is not a sandbox for other plugins, direct shell/network calls, or other applications.
- Model IDs, variants, and free-tier availability are tied to the OpenCode catalog and provider terms at install time.
