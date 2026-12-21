# Implementation Plan: Google Free Capacity Lane

Source spec: SPEC.md

## Overview

Add a first-class, explicitly verified Google Free routing lane to the existing capacity-aware OpenCode plugin. Google eligibility is gated by configuration, a future billing-disabled attestation, a narrow model allowlist, exact endpoint guards, live catalog metadata, daily request budgets, and task caps. The change updates policy, usage accounting, hook wiring, docs, example config, and the installed global plugin after repository validation.

## Architecture decisions

- **Separate billing pool:** direct Google is `google-free`, distinct from OpenCode `free`, OpenCode Go, and ChatGPT. This preserves no-paid behavior while allowing `/routing free` to include the Google lane.
- **Explicit attestation:** the user’s current billing state cannot be inferred from the OpenCode credential alone. A future `billingDisabledVerifiedUntil` timestamp makes the assumption reviewable and expirable.
- **Static allowlist + live catalog:** only six documented free-tier model IDs are eligible; enabled status, capabilities, limits, and variants still come from OpenCode’s live model list.
- **Route order is capability-first:** Google is included in ordinary task route chains, with premium/strong variants for hard work and Flash-Lite variants for routine/overflow. No paid Google model or ambiguous alias is added.
- **Conservative daily budgeting:** request counts reset at midnight Pacific, caps are configurable, soft pressure avoids expensive variants, and task-share limits force fallback before one task consumes a model’s daily allowance.
- **Keep compatibility:** when Google is disabled or unattested, all existing route chains and tests remain unchanged.

## Task List

### Phase 1: Eligibility foundation

- [ ] Task 1: Add explicit Google Free route and endpoint policy.
- [ ] Task 2: Make billing attestation and profile eligibility part of model selection.

### Checkpoint: Eligibility foundation

- [ ] `node --test policy.test.mjs usage.test.mjs`
- [ ] `npm run check:full`

### Phase 2: Capacity accounting

- [ ] Task 3: Add Google Free defaults, request windows, and budget scoring.
- [ ] Task 4: Insert Google candidates into task and escalation chains.

### Checkpoint: Capacity accounting

- [ ] `node --test policy.test.mjs usage.test.mjs`
- [ ] `npm run check:full`

### Phase 3: Plugin runtime and observability

- [ ] Task 5: Wire Google settings, connection checks, cooldowns, and request accounting into `index.js`.
- [ ] Task 6: Extend routing status/usage output and audit metadata.

### Checkpoint: Runtime

- [ ] `node --test adaptive.test.mjs checkpoint.test.mjs`
- [ ] `npm run check:full`

### Phase 4: Documentation, global install, and live verification

- [ ] Task 7: Update README, example config, workflow instructions, security notes, and version.
- [ ] Task 8: Deploy the tested plugin to `%USERPROFILE%\\.config\\opencode\\adaptive-routing` after checks pass.
- [ ] Task 9: Run one bounded live smoke test and verify no paid model or endpoint is used.

### Checkpoint: Complete

- [ ] All acceptance criteria met
- [ ] Full checks pass
- [ ] Global plugin matches repository version
- [ ] Ready for review and ship

## Task details

### Task 1: Add explicit Google Free route and endpoint policy

**Files:** `adaptive-routing/policy.mjs`, `adaptive-routing/policy.test.mjs`  
**Dependencies:** None  
**Acceptance:**
- Six approved refs exist; no Carbon/Neon/Pro/alias refs exist.
- Direct interactions POST is allowed at `/v1beta/interactions` and `/v1beta/interactions?alt=sse`.
- Other endpoints, GET, userinfo, hash, and query API keys are rejected.
- `family("google/...")` returns `google`.
- Strong Google variants are included in the premium set.

### Task 2: Make billing attestation and profile eligibility part of model selection

**Files:** `adaptive-routing/policy.mjs`, `adaptive-routing/policy.test.mjs`, `adaptive-routing/checkpoint.test.mjs`  
**Dependencies:** Task 1  
**Acceptance:**
- Google eligibility requires enabled flag, future attestation, expected active connection, live catalog entry, and approved ref.
- Disabled/expired/unconfigured state rejects Google but leaves all existing lanes unchanged.
- `/routing free` can use eligible Google and rejects Go/ChatGPT.
- Manual eligibility still uses the same allowlist.

### Task 3: Add Google Free defaults, request windows, and budget scoring

**Files:** `adaptive-routing/usage.mjs`, `adaptive-routing/usage.test.mjs`  
**Dependencies:** Task 1  
**Acceptance:**
- `poolOf("google/...")` returns `google-free`.
- Default per-model daily caps and task-share limits normalize correctly.
- Pacific midnight reset windows count model requests.
- Soft/hard behavior and cooldown keys block selection as specified.
- Usage status reports Google counts, caps, remaining, reset, and attestation state.

### Task 4: Insert Google candidates into task and escalation chains

**Files:** `adaptive-routing/policy.mjs`, `adaptive-routing/policy.test.mjs`, `adaptive-routing/usage.test.mjs`  
**Dependencies:** Tasks 1, 3  
**Acceptance:**
- Google disabled preserves current expected chains.
- Enabled chains follow approved task roles.
- Review family exclusion treats Google as distinct.
- Caps cause automatic selection of the next eligible lane.

### Task 5: Wire Google settings, connection checks, cooldowns, and request accounting into `index.js`

**Files:** `adaptive-routing/index.js`, `adaptive-routing/adaptive.test.mjs`  
**Dependencies:** Tasks 2, 3, 4  
**Acceptance:**
- Plugin options normalize Google configuration.
- Active connection is checked without logging secrets.
- Route, retry, step, and model-request paths use the Google pool.
- Google models can be selected and fallback automatically within a task.
- Existing manual/pin and endpoint behavior is preserved.

### Task 6: Extend routing status/usage output and audit metadata

**Files:** `adaptive-routing/index.js`, `adaptive-routing/adaptive.test.mjs`  
**Dependencies:** Task 5  
**Acceptance:**
- `/routing status` shows Google active/expired/disabled/limited.
- `/routing usage` shows per-model daily state and billing attestation.
- Logs include `google-free` billing class and route decision reason without prompt/key/body content.

### Task 7: Update documentation, config examples, workflow guidance, and version

**Files:** `README.md`, `SECURITY.md`, `examples/opencode.json`, `examples/AGENTS.md`, `adaptive-routing/package.json`  
**Dependencies:** Tasks 1–6  
**Acceptance:**
- Public docs explain Google lane, attestation, default caps, free semantics, verified/estimated/unavailable status.
- Example config includes safe defaults.
- Version becomes `2.2.0`.

### Task 8: Deploy the tested plugin globally

**Files:** global `%USERPROFILE%\\.config\\opencode\\adaptive-routing`  
**Dependencies:** Task 7 and full checks  
**Acceptance:**
- Back up the existing global folder with a timestamp under state directory.
- Copy repository files.
- Verify hash/version parity.

### Task 9: Bounded live smoke

**Dependencies:** Task 8  
**Acceptance:**
- `/reload` and `/routing status` show Google state.
- Send one minimal prompt to the lowest-cost Google variant using no project content.
- Verify routing log records selection and request accounting without paid endpoints.

## Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Google daily cap guess is too high | Intermittent 429 and fallback churn | Conservative defaults, task caps, persisted cooldowns, configurable overrides |
| Billing enabled later despite attestation | Potential metered cost | Exact paid-only model exclusion, attestation expiry, endpoint allowlist, manual recheck requirement |
| Google model quality differs by task | Rework could waste allowance | Use strong variants only at task boundaries, progressive escalation, learned outcome stats where samples exist |
| Direct provider expansion weakens guardrails | Unapproved data or billing route | Explicit connection ID, exact endpoint, static model list, no auxiliary use |
| Global plugin drift | Repository does not describe runtime | Checksum verification and global install as an explicit task |

## Open questions

None.
