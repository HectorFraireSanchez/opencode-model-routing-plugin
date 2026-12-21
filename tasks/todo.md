# Task List: Google Free Capacity Lane

Source spec: SPEC.md

## Phase 1: Eligibility foundation

- [x] Task 1: Add explicit Google Free route and endpoint policy
  - Acceptance: six approved models only; exact Google interactions endpoint guard; family/premium classification correct.
  - Verify: `node --test policy.test.mjs usage.test.mjs`; `npm run check:full`
  - Files: `adaptive-routing/policy.mjs`, `adaptive-routing/policy.test.mjs`
- [x] Task 2: Make billing attestation and profile eligibility part of model selection
  - Acceptance: disabled/expired/unconfigured gates Google; free profile admits Google but rejects Go/ChatGPT; existing defaults unchanged.
  - Verify: `node --test policy.test.mjs`; `npm run check:full`
  - Files: `adaptive-routing/policy.mjs`, `adaptive-routing/policy.test.mjs`, `adaptive-routing/checkpoint.test.mjs`

### Checkpoint: Eligibility foundation

- [ ] `node --test policy.test.mjs usage.test.mjs`
- [ ] `npm run check:full`

## Phase 2: Capacity accounting

- [x] Task 3: Add Google Free defaults, request windows, and budget scoring
  - Acceptance: `google-free` pool, Pacific daily caps, task shares, cooldowns, soft/hard decisions, usage reporting.
  - Verify: `node --test usage.test.mjs`; `npm run check:full`
  - Files: `adaptive-routing/usage.mjs`, `adaptive-routing/usage.test.mjs`
- [x] Task 4: Insert Google candidates into task and escalation chains
  - Acceptance: Google disabled preserves current order; enabled follows approved roles; review families and caps work.
  - Verify: `node --test policy.test.mjs usage.test.mjs`; `npm run check:full`
  - Files: `adaptive-routing/policy.mjs`, `adaptive-routing/policy.test.mjs`, `adaptive-routing/usage.test.mjs`

### Checkpoint: Capacity accounting

- [ ] `node --test policy.test.mjs usage.test.mjs`
- [ ] `npm run check:full`

## Phase 3: Plugin runtime and observability

- [x] Task 5: Wire Google settings, connection checks, cooldowns, and request accounting into `index.js`
  - Acceptance: automatic Google selection and fallback across a task; manual/pin preserved; no secrets logged.
  - Verify: `node --test adaptive.test.mjs checkpoint.test.mjs`; `npm run check:full`
  - Files: `adaptive-routing/index.js`, `adaptive-routing/adaptive.test.mjs`
- [x] Task 6: Extend routing status/usage output and audit metadata
  - Acceptance: status/usage report Google state, daily caps, resets, remaining, attestation; logs redacted.
  - Verify: `node --test adaptive.test.mjs`; `npm run check:full`
  - Files: `adaptive-routing/index.js`, `adaptive-routing/adaptive.test.mjs`

### Checkpoint: Runtime

- [ ] `node --test adaptive.test.mjs checkpoint.test.mjs`
- [ ] `npm run check:full`

## Phase 4: Documentation, global install, and live verification

- [x] Task 7: Update README, example config, workflow instructions, security notes, and version
  - Acceptance: all behavior and safety caveats documented; version 2.2.0.
  - Verify: `npm run check:full`
  - Files: `README.md`, `SECURITY.md`, `examples/opencode.json`, `examples/AGENTS.md`, `adaptive-routing/package.json`
- [x] Task 8: Deploy the tested plugin globally
  - Acceptance: backup, copy, checksum/version parity.
  - Verify: compare repo/global files and plugin version.
  - Files: global adaptive-routing directory
- [ ] Task 9: Run one bounded live smoke test
  - Acceptance: reload status shows Google state; minimal prompt uses an approved Google model; no paid endpoint.
  - Verify: routing log and model request guard behavior.

### Checkpoint: Complete

- [ ] All acceptance criteria met
- [ ] Full checks pass
- [ ] Global plugin matches repository version
- [ ] Ready for review and ship
