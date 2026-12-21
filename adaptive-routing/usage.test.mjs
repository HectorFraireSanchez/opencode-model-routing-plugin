import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyAuthoritativeLimits, catalogRate, compactThreshold, emptyLedger, extractUsageFromBody, fallbackOrder,
  formatUsage, freeModelState, learnedRate, normalizeBudget, parseCodexHeaders, parseGoUsagePayload, poolOf, poolState,
  recordAllowance, recordMeter, recordOutcome, recordStep, selectRoute, shouldCompact, trimToolResult,
  truncateText,
} from "./usage.mjs";
import { isPremium, isVerificationCommand, models } from "./policy.mjs";

const now = Date.UTC(2026, 11, 19, 12, 0, 0);

test("ledger normalizes config and computes Go rolling, weekly, monthly, task and learned rates", () => {
  const budget = normalizeBudget({ go: { monthlyUsd: 10, taskSharePercent: 10 }, context: { compactAfterTokens: 50000 } });
  assert.equal(budget.go.monthlyUsd, 10);
  assert.equal(budget.context.compactAfterTokens, 50000);
  assert.equal(budget.context.autoCompact, true);
  const ledger = emptyLedger();
  recordAllowance(ledger, { at: now - 6 * 60 * 60 * 1000, sessionID: "s1", model: models.qwen,
    allowance: 0.5, billingSource: "go", tokens: { input: 1_000_000, output: 0 } });
  recordAllowance(ledger, { at: now - 30 * 60 * 1000, sessionID: "s1", model: models.goDeepHigh,
    allowance: 1, billingSource: "go", tokens: { input: 500_000, output: 0 } });
  const rolling = poolState(ledger, "go", now, budget, { sessionID: "s1", taskStartedAt: now - 60 * 60 * 1000 });
  assert.equal(rolling.percent, 15);
  assert.equal(rolling.taskPercent, 10);
  assert.equal(rolling.blocked, true);
  assert.equal(rolling.reason, "task-share-cap");
  assert.equal(rolling.windows.weekly.percent, 15);
  assert.equal(rolling.windows.monthly.percent, 15);
  assert.equal(rolling.windows.rolling.percent, 10);
  assert.equal(learnedRate(ledger, models.goDeepHigh), 2);
  assert.equal(learnedRate(ledger, models.qwen), 0.5);
});

test("Google Free pool tracks configured caps, Pacific daily resets, task share, and attestation", () => {
  const now = Date.parse("2026-12-20T12:00:00-08:00");
  const budget = normalizeBudget({ googleFree: { enabled: true, attestationUntil: now + 3 * 86400000 } });
  assert.equal(poolOf(models.google38), "google-free");
  assert.equal(budget.googleFree.requestLimits["google/gemini-3.8-flash"], 15);
  const ledger = emptyLedger();
  for (let i = 0; i < 8; i++) recordStep(ledger, { at: now - 1000 - i, sessionID: "s1", model: models.google38,
    task: "engineering", tokens: { input: 100, output: 10 }, cost: 0 });
  const used = poolState(ledger, "google-free", now, budget, { sessionID: "s1", taskStartedAt: now - 10000, ref: models.google38 });
  assert.equal(used.count, 8);
  assert.equal(used.limit, 15);
  assert.equal(used.percent, 53.333333333333336);
  assert.equal(used.blocked, true);
  assert.equal(used.reason, "task-share-cap");
  const reset = new Date(used.windows.daily.resetsAt);
  const pacificNoon = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric" })
    .format(reset);
  assert.equal(reset.getUTCDay(), now < reset ? 1 : reset.getUTCDay());
  assert.notEqual(pacificNoon, "12");
  for (let i = 0; i < 8; i++) recordStep(ledger, { at: used.windows.daily.resetsAt + i, sessionID: "s2",
    model: models.google38, task: "engineering", tokens: { input: 100, output: 10 } });
  const fresh = poolState(ledger, "google-free", used.windows.daily.resetsAt + 1000, budget, {
    sessionID: "s1", taskStartedAt: now - 10000, ref: models.google38 });
  assert.equal(fresh.count, 8);
  assert.equal(fresh.blocked, false);
  assert.equal(fresh.reason, "ok");
  const soft = poolState(ledger, "google-free", used.windows.daily.resetsAt + 2000, budget, {
    sessionID: "s2", taskStartedAt: used.windows.daily.resetsAt, ref: models.google38 });
  assert.equal(soft.count, 8);
  assert.equal(soft.blocked, true);
  assert.equal(soft.reason, "task-share-cap");
  const hard = emptyLedger();
  for (let i = 0; i < 15; i++) recordStep(hard, { at: now - 1000 + i, sessionID: "s3", model: models.googleHydrogen,
    task: "critical", tokens: { input: 100, output: 10 } });
  const hardState = poolState(hard, "google-free", now, budget, { sessionID: "s3", taskStartedAt: now + 1,
    ref: models.googleHydrogen, critical: true });
  assert.equal(hardState.count, 15);
  assert.equal(hardState.blocked, true);
  assert.equal(hardState.reason, "window-limited");
  const expired = poolState(ledger, "google-free", now, normalizeBudget({ googleFree: { enabled: true,
    attestationUntil: now - 1 } }), { sessionID: "s1", taskStartedAt: now, ref: models.google38 });
  assert.equal(expired.blocked, true);
  assert.equal(expired.reason, "attestation-expired");
  const noModelsBudget = normalizeBudget({ googleFree: { enabled: true, attestationUntil: now + 3600000 } });
  noModelsBudget.googleFree.requestLimits = {};
  const noModels = poolState(ledger, "google-free", now, noModelsBudget, { ref: models.google38 });
  assert.equal(noModels.reason, "google-model-disabled");
  assert.equal(noModels.blocked, true);
});

test("Pacific daily reset lands on real midnight across DST transitions", () => {
  const budget = normalizeBudget({ googleFree: { enabled: true, attestationUntil: Date.parse("2027-01-01T00:00:00Z") } });
  const cases = [
    ["2026-03-08T12:00:00-07:00", "2026-03-09T00:00:00-07:00"],
    ["2026-11-01T12:00:00-08:00", "2026-11-02T00:00:00-08:00"],
    ["2026-12-20T12:00:00-08:00", "2026-12-21T00:00:00-08:00"],
  ];
  for (const [at, expectedReset] of cases) {
    const now = Date.parse(at);
    const ledger = emptyLedger();
    recordStep(ledger, { at: now - 1000, sessionID: "s", model: models.google38, tokens: { input: 10, output: 1 } });
    const state = poolState(ledger, "google-free", now, budget, { sessionID: "s", taskStartedAt: now - 1000,
      ref: models.google38 });
    assert.equal(state.windows.daily.resetsAt, Date.parse(expectedReset), at);
  }
});

test("Google soft usage avoids premium variants for non-critical work", () => {
  const current = Date.parse("2026-12-20T12:00:00-08:00");
  const budget = normalizeBudget({ googleFree: { enabled: true, attestationUntil: current + 86400000 } });
  const ledger = emptyLedger();
  for (let i = 0; i < 4; i++) {
    recordStep(ledger, { at: current - 10 + i, model: models.googleHelium, tokens: { input: 100, output: 10 } });
  }
  const ordinary = selectRoute([models.googleHelium, models.google36], {
    ledger, budget, now: current, promptTokens: 20000, isEligible: () => true, isPremium,
  });
  assert.equal(ordinary.selected, models.google36);
  assert.ok(ordinary.skipped.some((item) => item.reason === "soft-threshold-premium"));
  const critical = selectRoute([models.googleHelium, models.google36], {
    ledger, budget, now: current, promptTokens: 20000, isEligible: () => true, isPremium, critical: true,
  });
  assert.equal(critical.selected, models.googleHelium);
});

test("authoritative meters override local estimates and support rate-limited windows", () => {
  const budget = normalizeBudget();
  const ledger = emptyLedger();
  const payload = parseGoUsagePayload({ usage: {
    rolling: { status: "ok", percent: 25, resetsAt: new Date(now + 3600000).toISOString() },
    weekly: { status: "rate-limited", percent: 100, resetsAt: new Date(now + 2 * 86400000).toISOString() },
    monthly: { status: "ok", percent: 60, resetsAt: new Date(now + 10 * 86400000).toISOString() },
  } });
  applyAuthoritativeLimits(ledger, { go: payload }, "s1", now);
  const state = poolState(ledger, "go", now, budget, { sessionID: "s1", taskStartedAt: now });
  assert.equal(state.blocked, true);
  assert.equal(state.reason, "window-limited-weekly");
  assert.equal(state.windows.rolling.percent, 25);
});

test("ChatGPT headers, thresholds, task caps and unknown meters behave conservatively", () => {
  const budget = normalizeBudget();
  const ledger = emptyLedger();
  assert.equal(poolState(ledger, "chatgpt", now, budget, {}).reason, "unknown");
  const headers = new Headers({
    "x-codex-primary-used-percent": "72",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(Math.floor((now + 3600000) / 1000)),
    "x-codex-secondary-used-percent": "40",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": String(Math.floor((now + 4 * 86400000) / 1000)),
  });
  const parsed = parseCodexHeaders(headers, now);
  assert.equal(parsed.rolling.percent, 72);
  assert.equal(parsed.weekly.percent, 40);
  assert.equal(parsed.rolling.resetsAt, now + 3600000);
  recordMeter(ledger, { at: now - 1000, sessionID: "other", pool: "chatgpt", window: "rolling",
    percent: 70, limited: false, resetsAt: now + 3600000, source: "response-header" });
  recordMeter(ledger, { at: now - 1000, sessionID: "other", pool: "chatgpt", window: "weekly",
    percent: 38, limited: false, resetsAt: now + 4 * 86400000, source: "response-header" });
  for (const [window, meter] of Object.entries(parsed)) {
    recordMeter(ledger, { at: now, sessionID: "s1", pool: "chatgpt", window, ...meter });
  }
  const state = poolState(ledger, "chatgpt", now, budget, { sessionID: "s1", taskStartedAt: now - 500 });
  assert.equal(state.percent, 72);
  assert.equal(state.soft, true);
  assert.equal(state.blocked, false);
  assert.equal(state.taskPercent, 2);
  recordMeter(ledger, { at: now + 1, sessionID: "s1", pool: "chatgpt", window: "rolling",
    percent: 92, limited: false, resetsAt: now + 3600000, source: "response-header" });
  assert.equal(poolState(ledger, "chatgpt", now + 1, budget, { sessionID: "s1", taskStartedAt: now - 500 }).blocked, true);
  // Critical work can use the reserve (90-100%) until the window is actually exhausted.
  assert.equal(poolState(ledger, "chatgpt", now + 1, budget, { sessionID: "s1", taskStartedAt: now - 500, critical: true }).blocked, false);
  const critical = poolState(ledger, "chatgpt", now + 1, budget, { sessionID: "s1", taskStartedAt: now - 500, critical: true });
  assert.equal(critical.taskPercent, 22);
});

test("paid balance overage pauses Go immediately, while free models stay available", () => {
  const budget = normalizeBudget();
  const ledger = emptyLedger();
  recordAllowance(ledger, { at: now, sessionID: "s", model: models.qwen, allowance: 0.01,
    billingSource: "balance", tokens: { input: 1000, output: 100 } });
  const state = poolState(ledger, "go", now, budget, { sessionID: "s", taskStartedAt: now, critical: true });
  assert.equal(state.blocked, true);
  assert.equal(state.reason, "paid-overage-observed");
  assert.deepEqual(formatUsage(ledger, now, budget).includes("balance overage observed"), true);
});

test("selector skips hard-threshold, task-cap, cooldown and premium-cap models and keeps quality order otherwise", () => {
  const budget = normalizeBudget({ go: { monthlyUsd: 10, hardPercent: 90, softPercent: 70, taskSharePercent: 15 },
    score: { switchCostWeight: 0 } });
  const ledger = emptyLedger();
  recordMeter(ledger, { at: now, sessionID: "other", pool: "go", window: "monthly", percent: 85,
    limited: false, resetsAt: now + 100000, source: "authoritative" });
  const chain = [models.glmPro, models.qwen, models.solHigh, models.deepHigh];
  const decision = selectRoute(chain, {
    ledger, budget, now, sessionID: "s", taskStartedAt: now + 1, current: models.glmPro,
    promptTokens: 20000, isEligible: () => true, isPremium,
    catalogCost: () => 1,
  });
  assert.equal(decision.selected, models.qwen);
  assert.ok(decision.skipped.some((item) => item.reason === "soft-threshold-premium"));
  // Crossing the reserve threshold blocks non-critical Go routes entirely.
  recordMeter(ledger, { at: now + 1, sessionID: "other", pool: "go", window: "monthly", percent: 95,
    limited: false, resetsAt: now + 100000, source: "authoritative" });
  const reserved = selectRoute([models.glmPro, models.qwen, models.deepHigh], {
    ledger, budget, now: now + 2, sessionID: "s", taskStartedAt: now + 1, current: models.glmPro,
    promptTokens: 20000, isEligible: () => true, isPremium, catalogCost: () => 1,
  });
  assert.equal(reserved.selected, models.deepHigh);
  assert.ok(reserved.skipped.some((item) => item.reason === "reserve-threshold"));
  // Critical work can use the reserve, but the per-task cap and premium-step cap still apply.
  const fresh = emptyLedger();
  const critical = selectRoute(chain, {
    ledger: fresh, budget, now, sessionID: "s", taskStartedAt: now, current: models.glmPro,
    promptTokens: 20000, isEligible: () => true, isPremium, catalogCost: () => 1, critical: true,
    premiumBlocked: true,
  });
  assert.equal(critical.selected, models.qwen);
  assert.ok(critical.skipped.some((item) => item.reason === "expensive-step-cap"));
  // Free model requests are not blocked by subscription limits.
  ledger.meters.go = { monthly: { percent: 100, limited: true, resetsAt: now + 100000, source: "authoritative" } };
  const fallback = selectRoute([models.qwen, models.deepHigh], {
    ledger, budget, now: now + 2, sessionID: "s", taskStartedAt: now + 1, current: models.qwen,
    promptTokens: 20000, isEligible: () => true, isPremium, catalogCost: () => 1,
  });
  assert.equal(fallback.selected, models.deepHigh);
});

test("selector accounts for model allowance rates, outcomes and switching cost", () => {
  const budget = normalizeBudget({ go: { monthlyUsd: 10, hardPercent: 100, softPercent: 100 },
    score: { rankWeight: 1, costWeight: 1_000_000, switchCostWeight: 0, reworkWeight: 10, minSamples: 2 } });
  const ledger = emptyLedger();
  for (let i = 0; i < 3; i++) {
    recordAllowance(ledger, { at: now - i, sessionID: "s", model: models.qwen,
      allowance: 0.001, billingSource: "go", tokens: { input: 1_000_000 } });
    recordAllowance(ledger, { at: now - i, sessionID: "s", model: models.goDeepHigh,
      allowance: 0.05, billingSource: "go", tokens: { input: 1_000_000 } });
  }
  const decision = selectRoute([models.goDeepHigh, models.qwen], {
    ledger, budget, now, sessionID: "s", taskStartedAt: now - 1000, current: models.goDeepHigh,
    promptTokens: 200_000, isEligible: () => true, isPremium, catalogCost: () => 1,
  });
  assert.equal(decision.selected, models.qwen);
  recordOutcome(ledger, { at: now, models: [models.qwen], passed: true });
  recordOutcome(ledger, { at: now + 1, models: [models.qwen], passed: true });
  recordOutcome(ledger, { at: now + 2, models: [models.qwen], passed: false });
  assert.equal(ledger.outcomes[models.qwen.split("#")[0]].passed, 2);
  const switched = selectRoute([models.qwen, models.goDeepHigh], {
    ledger, budget, now, sessionID: "s", taskStartedAt: now, current: models.qwen,
    promptTokens: 100_000, isEligible: () => true, isPremium, catalogCost: () => 1,
  });
  assert.equal(switched.selected, models.qwen);
  assert.equal(learnedRate(ledger, models.qwen), 0.001);
});

test("free failures try free alternatives before subscription pools; subscription failures prefer other providers", () => {
  const chain = [models.deepLow, models.hyFree, models.hyQuick, models.glmLow, models.luna];
  const order = fallbackOrder(chain, models.deepLow, 429);
  assert.deepEqual(order, [models.hyFree, models.hyQuick, models.glmLow, models.luna]);
  const goChain = [models.qwen, models.goDeepHigh, models.deepHigh, models.luna];
  assert.deepEqual(fallbackOrder(goChain, models.qwen, 429), [models.deepHigh, models.luna, models.goDeepHigh]);
});

test("usage extraction parses JSON and SSE responses without exposing the body", () => {
  const json = extractUsageFromBody(JSON.stringify({ usage: {
    prompt_tokens: 1200, completion_tokens: 300, cost: 0.00412,
    opencode: { billing_source: "go", list_cost: 0.01, allowance: 0.021,
      tokens: { input: 1200, output: 300, reasoning: 120, cache_read: 8000, cache_write_5m: 100 } },
  } }));
  assert.equal(json.allowance, 0.021);
  assert.equal(json.billingSource, "go");
  assert.equal(json.listCost, 0.01);
  assert.equal(json.tokens.cache.read, 8000);
  assert.equal(json.tokens.cache.write, 100);
  const sse = extractUsageFromBody([
    'data: {"choices":[{"delta":{"content":"hi"}}]}',
    'data: {"usage":{"prompt_tokens":10,"completion_tokens":2,"opencode":{"allowance":0.002,"billing_source":"go","tokens":{"input":10,"output":2}}}}',
    "data: [DONE]",
  ].join("\n"));
  assert.equal(sse.allowance, 0.002);
  assert.equal(sse.tokens.input, 10);
  assert.equal(extractUsageFromBody("not json"), undefined);
});

test("context helpers trim large shell output, block redundant work, and trigger compaction conservatively", () => {
  const budget = normalizeBudget({ context: { maxToolOutputChars: 100, compactAfterTokens: 50000,
    compactShare: 0.55, minStepsBetweenCompactions: 4 } });
  const long = "x".repeat(500);
  const cut = truncateText(long, 100);
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length < long.length);
  assert.match(cut.text, /characters omitted/);
  const trimmed = trimToolResult({ content: [{ type: "text", text: long }], metadata: { exitCode: 0 } }, 100);
  assert.equal(trimmed.truncated, true);
  assert.ok(trimmed.result.content[0].text.length < long.length);
  assert.equal(trimmed.result.metadata.exitCode, 0);
  assert.equal(trimToolResult({ content: "short" }, 100).truncated, false);
  assert.equal(compactThreshold({ input: 200000, context: 200000 }, budget), 50000);
  assert.equal(shouldCompact(60000, { input: 200000 }, budget, 0, 4, now), true);
  assert.equal(shouldCompact(60000, { input: 200000 }, budget, 0, 3, now), false);
  assert.equal(shouldCompact(60000, { input: 200000 }, budget, now - 10000, 4, now), false);
  const ledger = emptyLedger();
  const freeBudget = normalizeBudget({ free: { requestLimits: { "opencode/deepseek-v4.1-flash-free": 2 } } });
  for (let i = 0; i < 2; i++) recordStep(ledger, { at: now, sessionID: "s", model: models.deepLow, task: "routine",
    tokens: { input: 10, output: 2 }, cost: 0, outcome: "stop" });
  assert.equal(freeModelState(ledger, models.deepLow, now, freeBudget).blocked, true);
  assert.equal(isPremium(models.glmPro), true);
  assert.equal(isPremium(models.qwen), false);
  assert.equal(isVerificationCommand("npm test -- --watch=false"), true);
  assert.equal(isVerificationCommand("git status"), false);
  assert.ok(catalogRate({ cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0 } }] }) > 0);
  assert.equal(catalogRate({ cost: [] }), undefined);
});
