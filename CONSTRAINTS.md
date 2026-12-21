# Constraints

Last reviewed: 2026-12-20 by /go

## Floor (always enforced, no setup required)

- No new suppression comments: `@ts-ignore`, `@ts-nocheck`, `eslint-disable`, `biome-ignore`, `# noqa`, `# type: ignore`, `istanbul ignore`, `nosemgrep`, `gitleaks:allow`, or `Stryker disable`.
- No unimplemented stubs: “not implemented” throws, empty `catch` blocks, or bare `TODO` placeholders in production behavior.
- No skipped or deleted tests without a reason in the commit message.
- No secrets in source. Scanner findings report only rule and file:line; secret values are redacted.
- This file does not get weakened to make a change pass. Tightening is silent; loosening is a finding.

## Enforced with numbers

| Dimension | Rule | Checked by | Runs at |
|-----------|------|-----------|---------|
| Tests | All `node:test` suites pass | `npm test` | every task and CI |
| Coverage of changed lines | Every changed executable line under `adaptive-routing/` is covered | `node scripts/check-coverage.mjs` | task end and CI |
| Project coverage (line) | At least 94.68% (measured baseline 95.18%, 0.5-point tolerance) | `node scripts/check-coverage.mjs` | task end and CI |
| Project coverage (branch) | At least 77.67% (measured baseline 78.17%, 0.5-point tolerance) | `node scripts/check-coverage.mjs` | task end and CI |
| Project coverage (function) | At least 84.65% (measured baseline 85.15%, 0.5-point tolerance) | `node scripts/check-coverage.mjs` | task end and CI |
| Secrets | No credential-like source finding | `node scripts/check-secrets.mjs` (gitleaks when installed; redacted fallback otherwise) | fast, task, and CI |
| Diff floor | No suppressed checker, skipped/deleted test, removed assertion, unfinished stub, new exception, or weakened threshold | `node scripts/floor-guard.mjs` | fast, task, and CI |
| External security check | gitleaks scan passes in CI | `.github/workflows/test.yml` | CI |

Rationale for the coverage numbers: the suite was measured before enforcement, so the bar reflects the current codebase rather than an invented target. The tolerance absorbs floating-point rounding between adjacent runs. Changed-line coverage is strict because new behavior must have tests; declarations, comments, blank lines, imports, and structural braces are not executable requirements.

## Commands

- Fast stage (typically <5 seconds): `npm run check:fast`
- Task stage (target: ≤90 seconds): `npm run check:task`
- Full/CI stage: `npm run check:full`

## Measured, not yet enforced

| Metric | Today | Direction |
|--------|-------|-----------|
| Line coverage | 95.18% | must not fall |
| Branch coverage | 78.17% | must not fall |
| Function coverage | 85.15% | must not fall |
| Task-end checks | Under 90 seconds | must not exceed |

## Exceptions

| ID | Rule | Path | Reason | Owner | Expires |
|----|------|------|--------|-------|---------|
| — | — | — | None | — | — |
