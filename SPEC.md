# Spec: Google Free Capacity Lane — V1

Status: proposed  
Target: OpenCode 2.6.4 local model-routing plugin

## Objective

Extend the global adaptive router so the user’s billing-disabled Google API key becomes a first-class, automatically managed free capacity lane. The router should preserve rigorous engineering routing standards while reducing the chance of exhausting OpenCode Go’s 5-hour, weekly, or monthly allowance during ordinary coding work.

Success looks like:

- The agent automatically selects capable Google Free models when appropriate and falls back when their conservative daily limits are reached.
- Go and ChatGPT allowances are reserved for tasks that genuinely need their capability, independence, or availability.
- `/routing free` means “no paid usage,” not merely “OpenCode Free only.”
- The user normally does not need to monitor or change the selection manually.

## Scope

Google Free routing uses only these six catalog models and reasoning variants already exposed by the active Gemini integration:

| Pool role | Model | Default daily request cap |
|---|---|---:|
| Complex/high-risk | `google/gemini-helium#high` | 5 |
| Critical/strong reasoning | `google/gemini-4-hydrogen#high` | 10 |
| Engineering/plan/debug core | `google/gemini-3.8-flash#medium` | 15 |
| Verification/secondary engineering | `google/gemini-3.6-flash#medium` | 15 |
| Routine/exploration/verification | `google/gemini-3.5-flash-lite#low` | 100 |
| Last-resort low-cost | `google/gemini-3.1-flash-lite#low` | 100 |

The caps are conservative local safeguards because Google publishes per-project active limits in AI Studio rather than a complete current table for every free coding model. Users can override them in plugin options without code changes.

`gemini-4-carbon`, `gemini-4-neon`, `gemini-3.1-pro-preview`, custom-tools/pro variants, Deep Research, ambiguous `*-latest` aliases, image/video generation, and any other Google model remain ineligible.

## Current Behavior

The plugin:

- Allows only OpenCode Free, selected OpenCode Go models, and pinned ChatGPT OAuth.
- Treats `/routing free` as OpenCode Zero catalog routes only.
- Rejects direct `google` endpoints.
- Does not track Google request limits or reset windows.
- Does not include Google models in task route tables.

## New Behavior

### Availability gate

Google Free models become eligible only when all are true:

1. `googleFree.enabled` is true.
2. `googleFree.billingDisabledVerifiedUntil` is an ISO-8601 UTC instant in the future.
3. The active `google` integration is the configured Gemini API-key connection.
4. The model is one of the six explicit IDs above and is enabled in the live OpenCode catalog.
5. The request uses an exact approved Google Interactions endpoint.
6. The model has not reached its local daily request cap or an active failure cooldown.
7. The requested reasoning variant exists in the catalog.

If the verification timestamp expires, Google routing pauses automatically rather than guessing that billing is still disabled.

### Free profile semantics

- `/routing free` allows OpenCode Free and eligible Google Free models, but not OpenCode Go or ChatGPT.
- `/routing auto` may use all eligible OpenCode Free, Google Free, OpenCode Go, and pinned ChatGPT pools.
- `/routing manual` and `/routing pin` keep their explicit eligible selection and bypass automatic pool pressure, while model/connection/endpoint guards remain active.
- Auxiliary summary/compaction/title requests remain restricted to OpenCode Free catalog pricing; Google is not used for auxiliary inference in this change.

### Routing role

- **Routine, focused, exploration, documentation, and verification:** existing OpenCode Free routes remain preferred because they have no documented daily cap. Google Flash-Lite models become economical overflow and multimodal-capable fallbacks before paid pools.
- **Engineering, planning, and debugging:** Google `3.8 Flash medium` is the first workhorse candidate. If unavailable or rate-limited, fall back to existing free/Go routes.
- **Complex work:** Google Helium `high` is the first candidate; DeepSeek Free `max` and Go alternatives remain fallback/escalation routes.
- **Critical work:** Google Hydrogen `high` is the first candidate; existing Go premium routes remain available and are protected by the premium-step and task-share caps.
- **Independent review:** Google models are treated as a new implementation family. Review candidates exclude any family used during implementation and remain subject to independent-model rules.
- **Visual/multimodal:** eligible Google models are included after existing free candidates and before Go multimodal routes when attachment capabilities match.

All route candidates continue through the existing eligibility, context, media, manual-pin, privacy-free profile, cooldown, and budget-score filters. Google is a normal capacity pool, not a permanent model assignment.

### Budget protection

- Track one request per completed model step, with a daily window from Google’s documented midnight Pacific reset.
- Enforce per-model caps using defaults above or explicit `googleFree.requestLimits` overrides.
- Enforce one global Google task-share default of 50% of a model’s daily cap.
- Persist cooldowns and reset information across reloads.
- Respect `Retry-After` and `429 RESOURCE_EXHAUSTED` responses.
- At soft usage (`>=70%`), avoid Google premium variants (`xhigh`, `high`) where a lower eligible variant meets the task.
- At task or daily limit, skip to OpenCode Free or another authorized pool automatically.
- The plugin does not treat Google’s published paid list prices as account charges. It uses these models only under an explicit future billing-disabled attestation.

### Observability

- `/routing status` reports Google Free enabled/expired/limited state and active daily windows.
- `/routing usage` reports each model’s daily request count, cap, reset time, remaining requests, cooldown, and billing attestation expiry.
- Route logs include `google-free` billing class and the decision reason.
- No prompt, repository content, Google API key, response body, or free-form justification is written to logs.

## Commands

From repository root:

```text
npm test
npm run check:fast
npm run check:task
npm run check:full
```

Install/update the global plugin after checks pass:

```powershell
$config = "$env:USERPROFILE\.config\opencode"
Copy-Item -Recurse -Force .\adaptive-routing $config
```

Reload plugin behavior from the OpenCode interface with `/reload`.

## Project structure

```text
adaptive-routing/
  index.js             OpenCode hook wiring and Google state integration
  policy.mjs           model allowlist, route tables, endpoint guards
  usage.mjs            ledger, daily windows, budget scoring
  *.test.mjs           unit and simulated integration tests
scripts/
  floor-guard.mjs
  check-secrets.mjs
  check-coverage.mjs
examples/
  opencode.json        Google Free configuration example
  AGENTS.md            routing workflow guidance
README.md              public behavior/configuration documentation
```

## Code style

Use small pure helpers in `policy.mjs`/`usage.mjs` and wire them through supported OpenCode hooks in `index.js`. Avoid hidden model assumptions by deriving catalog state from `ctx.model.list()` and by requiring an explicit endpoint path.

Example:

```js
export const googleFreeModels = Object.freeze([
  { ref: `${google}gemini-3.8-flash#medium`, dailyLimit: 15 },
  { ref: `${google}gemini-3.5-flash-lite#low`, dailyLimit: 100 },
]);
```

## Testing strategy

Use existing Node built-in test runner and simulated OpenCode context. Required coverage:

1. Model allowlist rejects Carbon, Neon, Pro, aliases, unknown models, and disabled variants.
2. Endpoint guard accepts only exact Google Interactions HTTPS paths and rejects query keys or other URLs.
3. Billing attestation disabled/expired/active states control eligibility.
4. `/routing free` admits eligible Google while rejecting Go/ChatGPT.
5. Daily request counts, Pacific midnight reset, task-share cap, soft-tier behavior, and 429 cooldown.
6. Route selection chooses expected model at task boundaries and changes between steps after caps/verification/failures.
7. Google models participate in independent-family review filtering.
8. Manual pins and explicit selections remain authoritative.
9. Existing provider-failure fallback and auxiliary guards remain intact.
10. `/routing usage` reports Google state without secrets.
11. One bounded live smoke test uses the lowest Google variant with a minimal prompt and verifies usage recording, without repository content or paid models.

Project coverage baseline must not fall, and every changed executable source line must be covered.

## Boundaries

### Always

- Keep direct Google requests inside the explicit allowlist and exact endpoint guard.
- Preserve existing OpenCode, Go, and ChatGPT guards.
- Treat missing/expired attestation as disabled.
- Preserve manual overrides, pins, profiles, and existing public/private routing restrictions.
- Run `npm run check:full` before global installation.
- Commit repo changes, then copy the tested `adaptive-routing/` directory to the global config directory.

### Ask first

- Adding more Google models or variants beyond the six specified.
- Changing default daily caps above the specified values.
- Allowing Google auxiliary compaction/summary requests.
- Enabling Google endpoints beyond the Interactions API.

### Never

- Commit or log the Google API key, credential values, prompts, repository contents, or response bodies.
- Route paid-only or unverified alias models.
- Automatically enable billing, change Google Cloud project settings, or create quota requests.
- Weaken constraints or skip tests to make checks pass.
- Push or deploy as part of the build loop.

## Success criteria

- The six approved Google Free models are eligible and can be selected automatically.
- Google Free usage appears in the persisted ledger and status/usage commands.
- Daily and task caps trigger automatic fallback before a user-visible usage wall.
- `/routing free` uses OpenCode Free and Google Free but rejects Go/ChatGPT.
- Manual pins and explicit overrides bypass budget switching.
- Existing provider, endpoint, authentication, and context guards pass.
- Full automated checks and one bounded live smoke test pass.
- Repo version, README, example config, workflow instructions, and security notes are updated.
- Global plugin matches the committed repo version.

## Out of scope (deferred)

- Authoritative per-project Google quota API integration—Google does not currently expose remaining free-tier requests through OpenCode.
- Automatic AI Studio billing verification—requires interactive account authentication and is intentionally replaced with a time-bounded attestation.
- Image, video, TTS, and embedding lanes—this change is for coding/chat routing only.
- Dynamic learned quality ranking across Google models—initial routing uses explicit capability tiers; learning can be added after samples accumulate.
- Project-level privacy tiers—the user explicitly accepts personal-project handling and the plugin’s existing provider-boundary policy remains unchanged.

## Open questions

None. Model set, free-profile behavior, default caps, and deployment scope are resolved by the Phase 2 interview.
