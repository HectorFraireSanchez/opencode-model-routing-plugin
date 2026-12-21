// Pure usage accounting and budget helpers. Everything here is deterministic and
// testable without OpenCode. The plugin stores the ledger in ctx.storage.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const DEFAULT_BUDGET = Object.freeze({
  cooldownMs: 60_000,
  taskExpensiveSteps: 8,
  go: {
    // OpenCode Go's usage response reports `opencode.allowance` in dollars of the
    // plan's monthly allowance. Set this to your plan's monthly allowance (Go = 10,
    // Go Plus = 40) or rely on authoritative meters when OpenCode exposes them.
    monthlyUsd: 10,
    monthlyResetDay: 1,
    softPercent: 70,
    hardPercent: 90,
    criticalTaskSharePercent: 25,
    taskSharePercent: 15,
  },
  chatgpt: {
    softPercent: 70,
    hardPercent: 90,
    criticalTaskSharePercent: 30,
    taskSharePercent: 20,
  },
  free: {
    softPercent: 100,
    // Optional per-model rolling request limits, e.g. { "opencode/model": 40 }.
    requestLimits: {},
  },
  googleFree: {
    enabled: false,
    attestationUntil: 0,
    expectedCredential: "",
    activeCredential: "",
    softPercent: 70,
    hardPercent: 100,
    taskSharePercent: 50,
    requestLimits: {
      "google/gemini-helium": 5,
      "google/gemini-4-hydrogen": 10,
      "google/gemini-3.8-flash": 15,
      "google/gemini-3.6-flash": 15,
      "google/gemini-3.5-flash-lite": 100,
      "google/gemini-3.1-flash-lite": 100,
    },
  },
  score: {
    rankWeight: 1,
    costWeight: 40,
    switchCostWeight: 60,
    pressureWeight: 3,
    reworkWeight: 4,
    minSamples: 3,
  },
  context: {
    autoCompact: true,
    compactAfterTokens: 100_000,
    compactShare: 0.55,
    minStepsBetweenCompactions: 8,
    maxToolOutputChars: 20_000,
    maxRepeatedToolCalls: 2,
    blockRepeatedReads: true,
    trimShellOutput: true,
  },
});

export function emptyLedger() {
  return { version: 1, events: [], rates: {}, outcomes: {}, meters: {}, cooldowns: {}, paidOverage: {} };
}

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const positive = (value, fallback) => (finite(value) && value > 0 ? value : fallback);
const percent = (value, fallback) => (finite(value) && value >= 0 && value <= 100 ? value : fallback);
const integer = (value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  finite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function normalizeBudget(options = {}) {
  const input = options && typeof options === "object" ? options : {};
  const d = DEFAULT_BUDGET;
  const go = { ...d.go, ...(input.go ?? {}) };
  const chatgpt = { ...d.chatgpt, ...(input.chatgpt ?? {}) };
  const free = { ...d.free, ...(input.free ?? {}) };
  const googleFree = { ...d.googleFree, ...(input.googleFree ?? {}) };
  const score = { ...d.score, ...(input.score ?? {}) };
  const context = { ...d.context, ...(input.context ?? {}) };
  return {
    cooldownMs: positive(input.cooldownMs, d.cooldownMs),
    taskExpensiveSteps: integer(input.taskExpensiveSteps, d.taskExpensiveSteps, 1, 1000),
    go: {
      monthlyUsd: positive(go.monthlyUsd, d.go.monthlyUsd),
      monthlyResetDay: integer(go.monthlyResetDay, d.go.monthlyResetDay, 1, 28),
      softPercent: percent(go.softPercent, d.go.softPercent),
      hardPercent: percent(go.hardPercent, d.go.hardPercent),
      taskSharePercent: percent(go.taskSharePercent, d.go.taskSharePercent),
      criticalTaskSharePercent: percent(go.criticalTaskSharePercent, d.go.criticalTaskSharePercent),
    },
    chatgpt: {
      softPercent: percent(chatgpt.softPercent, d.chatgpt.softPercent),
      hardPercent: percent(chatgpt.hardPercent, d.chatgpt.hardPercent),
      taskSharePercent: percent(chatgpt.taskSharePercent, d.chatgpt.taskSharePercent),
      criticalTaskSharePercent: percent(chatgpt.criticalTaskSharePercent, d.chatgpt.criticalTaskSharePercent),
    },
    free: {
      softPercent: percent(free.softPercent, d.free.softPercent),
      requestLimits: free.requestLimits && typeof free.requestLimits === "object" ? { ...free.requestLimits } : {},
    },
    googleFree: {
      enabled: googleFree.enabled === true,
      attestationUntil: finite(googleFree.attestationUntil) ? googleFree.attestationUntil
        : (typeof googleFree.attestationUntil === "string" ? Date.parse(googleFree.attestationUntil) || 0 : 0),
      expectedCredential: typeof googleFree.expectedCredential === "string" ? googleFree.expectedCredential : "",
      activeCredential: typeof googleFree.activeCredential === "string" ? googleFree.activeCredential : "",
      softPercent: percent(googleFree.softPercent, d.googleFree.softPercent),
      hardPercent: percent(googleFree.hardPercent, d.googleFree.hardPercent),
      taskSharePercent: percent(googleFree.taskSharePercent, d.googleFree.taskSharePercent),
      requestLimits: { ...d.googleFree.requestLimits, ...(googleFree.requestLimits ?? {}) },
    },
    score: {
      rankWeight: positive(score.rankWeight, d.score.rankWeight),
      costWeight: Math.max(0, finite(score.costWeight) ? score.costWeight : d.score.costWeight),
      switchCostWeight: Math.max(0, finite(score.switchCostWeight) ? score.switchCostWeight : d.score.switchCostWeight),
      pressureWeight: Math.max(0, finite(score.pressureWeight) ? score.pressureWeight : d.score.pressureWeight),
      reworkWeight: Math.max(0, finite(score.reworkWeight) ? score.reworkWeight : d.score.reworkWeight),
      minSamples: integer(score.minSamples, d.score.minSamples, 1, 1000),
    },
    context: {
      autoCompact: context.autoCompact !== false,
      compactAfterTokens: positive(context.compactAfterTokens, d.context.compactAfterTokens),
      compactShare: clamp(finite(context.compactShare) ? context.compactShare : d.context.compactShare, 0.2, 0.9),
      minStepsBetweenCompactions: integer(context.minStepsBetweenCompactions, d.context.minStepsBetweenCompactions, 1, 1000),
      maxToolOutputChars: positive(context.maxToolOutputChars, d.context.maxToolOutputChars),
      maxRepeatedToolCalls: integer(context.maxRepeatedToolCalls, d.context.maxRepeatedToolCalls, 1, 100),
      blockRepeatedReads: context.blockRepeatedReads !== false,
      trimShellOutput: context.trimShellOutput !== false,
    },
  };
}

export function poolOf(ref = "") {
  if (ref.startsWith("openai/")) return "chatgpt";
  if (ref.startsWith("opencode-go/")) return "go";
  if (ref.startsWith("google/")) return "google-free";
  return "free";
}

export function baseRef(ref = "") {
  return ref.split("#")[0];
}

export function mergeLedger(value) {
  const ledger = emptyLedger();
  if (!value || typeof value !== "object") return ledger;
  if (Array.isArray(value.events)) ledger.events = value.events.filter((event) => event && typeof event === "object");
  if (value.rates && typeof value.rates === "object") ledger.rates = { ...value.rates };
  if (value.outcomes && typeof value.outcomes === "object") ledger.outcomes = { ...value.outcomes };
  if (value.meters && typeof value.meters === "object") ledger.meters = { ...value.meters };
  if (value.cooldowns && typeof value.cooldowns === "object") ledger.cooldowns = { ...value.cooldowns };
  if (value.paidOverage && typeof value.paidOverage === "object") ledger.paidOverage = { ...value.paidOverage };
  return ledger;
}

export function pruneLedger(ledger, now, budget) {
  const keepAfter = now - Math.max(40 * DAY, 3 * 31 * DAY);
  if (ledger.events.length > 0) {
    ledger.events = ledger.events.filter((event) => (finite(event.at) ? event.at : 0) >= keepAfter);
    if (ledger.events.length > 2500) ledger.events = ledger.events.slice(-2500);
  }
  for (const [key, value] of Object.entries(ledger.cooldowns)) {
    if (!value || (finite(value.until) && value.until <= now)) delete ledger.cooldowns[key];
  }
  if (ledger.paidOverage?.go && ledger.paidOverage.go.monthlyResetAt && ledger.paidOverage.go.monthlyResetAt <= now) {
    delete ledger.paidOverage.go;
  }
  // Expire meters once their reset time has passed.
  for (const pool of Object.keys(ledger.meters)) {
    for (const [window, meter] of Object.entries(ledger.meters[pool] ?? {})) {
      if (!meter || (finite(meter.resetsAt) && meter.resetsAt <= now)) delete ledger.meters[pool][window];
    }
    if (Object.keys(ledger.meters[pool] ?? {}).length === 0) delete ledger.meters[pool];
  }
  void budget;
  return ledger;
}

function pushEvent(ledger, event) {
  ledger.events.push(event);
  if (ledger.events.length > 2500) ledger.events.splice(0, ledger.events.length - 2500);
  return ledger;
}

function tokenTotal(tokens = {}) {
  return (Number(tokens.input) || 0) + (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0) +
    (Number(tokens.cache?.read) || 0) + (Number(tokens.cache?.write) || 0);
}

export function recordStep(ledger, { at, sessionID, model, pool, task, tokens, cost, outcome }) {
  const normalizedTokens = {
    input: Number(tokens?.input) || 0,
    output: Number(tokens?.output) || 0,
    reasoning: Number(tokens?.reasoning) || 0,
    cache: { read: Number(tokens?.cache?.read) || 0, write: Number(tokens?.cache?.write) || 0 },
  };
  return pushEvent(ledger, {
    kind: "step", at, sessionID, model: baseRef(model), pool: pool ?? poolOf(model),
    task, tokens: normalizedTokens, tokensTotal: tokenTotal(normalizedTokens),
    cost: Number(cost) || 0, outcome: outcome ?? "unknown",
  });
}

export function recordAllowance(ledger, { at, sessionID, model, allowance, billingSource, tokens, listCost, cost }) {
  if (!finite(allowance) || allowance < 0) return ledger;
  const totalTokens = tokenTotal(tokens);
  const base = baseRef(model);
  const rate = ledger.rates[base] ?? { allowance: 0, tokens: 0, samples: 0 };
  rate.allowance += allowance;
  rate.tokens += totalTokens;
  rate.samples += 1;
  rate.updatedAt = at;
  ledger.rates[base] = rate;
  if (billingSource === "balance") {
    ledger.paidOverage.go = { at, model: base, allowance };
  }
  return pushEvent(ledger, {
    kind: "allowance", at, sessionID, model: base, pool: "go", allowance,
    billingSource: billingSource ?? "unknown", listCost: finite(listCost) ? listCost : undefined,
    cost: finite(cost) ? cost : undefined, tokensTotal: totalTokens,
  });
}

export function recordMeter(ledger, { at, sessionID, pool, window, percent: used, limited, resetsAt, source }) {
  if (!finite(used)) return ledger;
  ledger.meters[pool] ??= {};
  ledger.meters[pool][window] = {
    percent: clamp(used, 0, 100), limited: !!limited, resetsAt: finite(resetsAt) ? resetsAt : undefined,
    observedAt: at, source: source ?? "unknown",
  };
  return pushEvent(ledger, {
    kind: "meter", at, sessionID, pool, window, percent: clamp(used, 0, 100),
    limited: !!limited, resetsAt: finite(resetsAt) ? resetsAt : undefined, source: source ?? "unknown",
  });
}

export function recordCooldown(ledger, key, until, reason) {
  if (!key || !finite(until) || until <= 0) return ledger;
  const existing = ledger.cooldowns[key];
  if (!existing || until > existing.until) ledger.cooldowns[key] = { until, reason: reason ?? "unavailable" };
  return ledger;
}

export function cooldownActive(ledger, key, now) {
  const value = ledger.cooldowns?.[key];
  return !!(value && finite(value.until) && value.until > now);
}

export function cooldownInfo(ledger, key, now) {
  const value = ledger.cooldowns?.[key];
  return value && finite(value.until) && value.until > now ? value : undefined;
}

export function recordOutcome(ledger, { at, models = [], passed }) {
  for (const ref of new Set(models.map(baseRef))) {
    const stats = ledger.outcomes[ref] ?? { tasks: 0, passed: 0, failed: 0, updatedAt: at };
    stats.tasks += 1;
    if (passed) stats.passed += 1;
    else stats.failed += 1;
    stats.updatedAt = at;
    ledger.outcomes[ref] = stats;
  }
  return ledger;
}

export function learnedRate(ledger, ref) {
  const rate = ledger.rates?.[baseRef(ref)];
  if (!rate || !(rate.samples > 0) || !(rate.tokens > 0)) return undefined;
  return (rate.allowance / rate.tokens) * 1_000_000; // plan-currency allowance per 1M tokens
}

export function catalogRate(model) {
  if (!model?.cost?.length) return undefined;
  const costs = model.cost.map((entry) => ({
    input: Number(entry.input) || 0,
    output: Number(entry.output) || 0,
    read: Number(entry.cache?.read) || 0,
  }));
  const value = Math.min(...costs.map((entry) => entry.input + 0.25 * entry.output + 0.05 * entry.read));
  return value > 0 ? value : undefined;
}

const pacificParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function pacificMidnight(year, month, day) {
  const target = Date.UTC(year, month, day);
  let candidate = target + 8 * HOUR;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = pacificParts.formatToParts(new Date(candidate));
    const value = (type) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    const localAsUtc = Date.UTC(value("year"), value("month") - 1, value("day"),
      value("hour"), value("minute"), value("second"));
    const delta = target - localAsUtc;
    if (delta === 0) break;
    candidate += delta;
  }
  return candidate;
}

function pacificPartsFor(now) {
  const parts = pacificParts.formatToParts(new Date(now));
  return {
    year: Number(parts.find((part) => part.type === "year")?.value ?? 0),
    month: Number(parts.find((part) => part.type === "month")?.value ?? 1) - 1,
    day: Number(parts.find((part) => part.type === "day")?.value ?? 1),
  };
}

function pacificDayBounds(now) {
  const { year, month, day } = pacificPartsFor(now);
  const start = pacificMidnight(year, month, day);
  const next = pacificPartsFor(start + 36 * HOUR);
  return { start, end: pacificMidnight(next.year, next.month, next.day) };
}

function mondayUtc(now) {
  const date = new Date(now);
  const offset = (date.getUTCDay() + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - offset);
}

function monthStartUtc(now, resetDay) {
  const date = new Date(now);
  const day = clamp(integer(resetDay, 1, 1, 28), 1, 28);
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth();
  let start = Date.UTC(year, month, day);
  if (now < start) {
    month -= 1;
    if (month < 0) { month = 11; year -= 1; }
    start = Date.UTC(year, month, day);
  }
  const endDate = new Date(start);
  return { start, end: Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth() + 1, day) };
}

function goRolling(events, now) {
  const relevant = events.filter((event) => event.kind === "allowance" && finite(event.at) && event.at <= now + 1)
    .sort((a, b) => a.at - b.at);
  let start;
  let total = 0;
  for (const event of relevant) {
    if (start === undefined) start = event.at;
    if (event.at >= start + 5 * HOUR) {
      start = event.at;
      total = 0;
    }
    total += event.allowance;
  }
  if (start === undefined || now >= start + 5 * HOUR) {
    return { allowance: 0, resetsAt: start === undefined ? now + 5 * HOUR : start + 5 * HOUR };
  }
  return { allowance: total, resetsAt: start + 5 * HOUR };
}

function localGoWindows(ledger, now, budget) {
  const events = ledger.events.filter((event) => event.kind === "allowance" && finite(event.at));
  const rolling = goRolling(events, now);
  const week = mondayUtc(now);
  const weekAllowance = events.filter((event) => event.at >= week && event.at <= now + 1)
    .reduce((sum, event) => sum + event.allowance, 0);
  const month = monthStartUtc(now, budget.go.monthlyResetDay);
  const monthAllowance = events.filter((event) => event.at >= month.start && event.at <= now + 1)
    .reduce((sum, event) => sum + event.allowance, 0);
  const toPercent = (value) => clamp((value / budget.go.monthlyUsd) * 100, 0, Infinity);
  return {
    rolling: { percent: toPercent(rolling.allowance), allowance: rolling.allowance, resetsAt: rolling.resetsAt, limited: false, source: "estimated-allowance" },
    weekly: { percent: toPercent(weekAllowance), allowance: weekAllowance, resetsAt: week + 7 * DAY, limited: false, source: "estimated-allowance" },
    monthly: { percent: toPercent(monthAllowance), allowance: monthAllowance, resetsAt: month.end, limited: false, source: "estimated-allowance" },
  };
}

function authoritativeWindows(ledger, pool, now) {
  const stored = ledger.meters?.[pool];
  if (!stored) return undefined;
  const result = {};
  for (const [window, meter] of Object.entries(stored)) {
    if (!meter || !finite(meter.percent) || (finite(meter.resetsAt) && meter.resetsAt <= now)) continue;
    result[window] = { ...meter };
  }
  return Object.keys(result).length ? result : undefined;
}

export function taskWindowSpend(ledger, pool, sessionID, since, window, now) {
  if (!finite(since)) return { percent: 0, tokens: 0 };
  if (pool === "chatgpt") {
    const events = ledger.events.filter((event) => event.kind === "meter" && event.pool === "chatgpt" &&
      event.window === window && finite(event.at));
    const baseline = events.filter((event) => event.at < since).at(-1)?.percent;
    if (baseline === undefined) return { percent: 0, tokens: 0 };
    const latest = events.filter((event) => event.at >= since && event.sessionID === sessionID && event.at <= now + 1).at(-1)?.percent;
    return { percent: latest === undefined ? 0 : Math.max(0, latest - baseline), tokens: 0 };
  }
  const events = ledger.events.filter((event) => event.kind === "step" && event.pool === pool &&
    event.sessionID === sessionID && event.at >= since && event.at <= now + 1);
  return { percent: 0, tokens: events.reduce((sum, event) => sum + (Number(event.tokensTotal) || 0), 0) };
}

function googleRequestCount(ledger, base, start, end) {
  return ledger.events.filter((event) => event.kind === "step" && event.pool === "google-free" &&
    baseRef(event.model) === base && finite(event.at) && event.at >= start && event.at < end).length;
}

function googleTaskCount(ledger, base, sessionID, start, since, end) {
  if (!finite(since) || !sessionID) return 0;
  const from = Math.max(start, since);
  return ledger.events.filter((event) => event.kind === "step" && event.pool === "google-free" &&
    event.sessionID === sessionID && baseRef(event.model) === base && finite(event.at) && event.at >= from &&
    event.at < end).length;
}

function googlePoolState(ledger, now, budget, { ref, sessionID, taskStartedAt, critical }) {
  const gate = budget.googleFree;
  if (!gate.enabled) return { pool: "google-free", blocked: true, soft: false, reason: "google-disabled",
    percent: 100, taskPercent: 0, count: 0, limit: 0, remaining: 0 };
  if (!finite(gate.attestationUntil) || gate.attestationUntil <= now) {
    return { pool: "google-free", blocked: true, soft: false, reason: "attestation-expired", percent: 100,
      taskPercent: 0, count: 0, limit: 0, remaining: 0 };
  }
  const day = pacificDayBounds(now);
  const models = Object.keys(gate.requestLimits).filter((model) => !ref || baseRef(ref) === model);
  const details = models.map((model) => {
    const limit = Math.max(0, Math.floor(gate.requestLimits[model]));
    const count = googleRequestCount(ledger, model, day.start, day.end);
    const taskCount = googleTaskCount(ledger, model, sessionID, day.start, taskStartedAt, day.end);
    const percentValue = limit > 0 ? (count / limit) * 100 : 100;
    const taskPercent = limit > 0 ? (taskCount / limit) * 100 : 0;
    return { model, limit, count, remaining: Math.max(0, limit - count), taskCount, percent: percentValue, taskPercent };
  });
  if (details.length === 0) {
    return { pool: "google-free", blocked: true, soft: false, reason: "google-model-disabled", percent: 100,
      taskPercent: 0, count: 0, limit: 0, remaining: 0 };
  }
  const selected = details.find((entry) => entry.model === baseRef(ref));
  const countValue = selected ?? details.reduce((worst, entry) => entry.percent > worst.percent ? entry : worst);
  const taskLimit = critical ? Math.max(gate.taskSharePercent, 75) : gate.taskSharePercent;
  const atWindow = countValue.limit <= 0 || countValue.percent >= gate.hardPercent;
  const atTaskCap = countValue.taskPercent >= taskLimit;
  const reason = countValue.limit <= 0 ? "google-model-disabled" : atWindow ? "window-limited" :
    atTaskCap ? "task-share-cap" : countValue.percent >= gate.softPercent ? "soft-threshold" : "ok";
  return {
    pool: "google-free",
    blocked: reason !== "ok" && reason !== "soft-threshold",
    soft: countValue.percent >= gate.softPercent,
    reason,
    percent: countValue.percent,
    taskPercent: countValue.taskPercent,
    count: countValue.count,
    limit: countValue.limit,
    remaining: countValue.remaining,
    attestationUntil: gate.attestationUntil,
    windows: { daily: { percent: countValue.percent, count: countValue.count, limit: countValue.limit,
      resetsAt: day.end, source: "estimated-requests" } },
  };
}

function taskGoAllowance(ledger, sessionID, since, now) {
  if (!finite(since)) return 0;
  return ledger.events.filter((event) => event.kind === "allowance" && event.sessionID === sessionID &&
    finite(event.at) && event.at >= since && event.at <= now + 1)
    .reduce((sum, event) => sum + (Number(event.allowance) || 0), 0);
}

export function poolState(ledger, pool, now, budget, { sessionID, taskStartedAt, critical = false, ref } = {}) {
  if (pool === "go") {
    if (ledger.paidOverage?.go) {
      return { pool, blocked: true, soft: false, reason: "paid-overage-observed", percent: 100, taskPercent: 100, source: "response-billing-source" };
    }
    const windows = authoritativeWindows(ledger, "go", now) ?? localGoWindows(ledger, now, budget);
    const percentValue = Math.max(0, ...Object.values(windows).map((meter) => meter.percent));
    const limitedWindow = Object.entries(windows).find(([, meter]) => meter.limited);
    if (limitedWindow) {
      return { pool, blocked: true, soft: true, reason: `window-limited-${limitedWindow[0]}`, percent: 100, windows };
    }
    const taskAllowance = taskGoAllowance(ledger, sessionID, taskStartedAt, now);
    const taskPercent = clamp((taskAllowance / budget.go.monthlyUsd) * 100, 0, 100);
    const taskLimit = critical ? budget.go.criticalTaskSharePercent : budget.go.taskSharePercent;
    if (taskPercent >= taskLimit) {
      return { pool, blocked: true, soft: true, reason: "task-share-cap", percent: percentValue, taskPercent, windows };
    }
    const hard = critical ? 100 : budget.go.hardPercent;
    if (percentValue >= hard) {
      return { pool, blocked: true, soft: true, reason: critical ? "window-exhausted" : "reserve-threshold", percent: percentValue, taskPercent, windows };
    }
    return {
      pool, blocked: false, soft: percentValue >= budget.go.softPercent, reason: percentValue >= budget.go.softPercent ? "soft-threshold" : "ok",
      percent: percentValue, taskPercent, windows,
    };
  }
  if (pool === "chatgpt") {
    const windows = authoritativeWindows(ledger, "chatgpt", now);
    if (!windows) {
      const steps = ledger.events.filter((event) => event.kind === "step" && event.pool === "chatgpt" && event.at >= now - 5 * HOUR);
      return { pool, blocked: false, soft: false, reason: "unknown", percent: null, taskPercent: 0, windows: undefined,
        tokens5h: steps.reduce((sum, event) => sum + (Number(event.tokensTotal) || 0), 0) };
    }
    const percentValue = Math.max(0, ...Object.values(windows).map((meter) => meter.percent));
    const limitedWindow = Object.entries(windows).find(([, meter]) => meter.limited || meter.percent >= 100);
    if (limitedWindow) {
      return { pool, blocked: true, soft: true, reason: `window-limited-${limitedWindow[0]}`, percent: 100, windows };
    }
    let taskPercent = 0;
    for (const window of Object.keys(windows)) {
      taskPercent = Math.max(taskPercent, taskWindowSpend(ledger, "chatgpt", sessionID, taskStartedAt, window, now).percent);
    }
    const taskLimit = critical ? budget.chatgpt.criticalTaskSharePercent : budget.chatgpt.taskSharePercent;
    if (taskPercent >= taskLimit) {
      return { pool, blocked: true, soft: true, reason: "task-share-cap", percent: percentValue, taskPercent, windows };
    }
    const hard = critical ? 100 : budget.chatgpt.hardPercent;
    if (percentValue >= hard) {
      return { pool, blocked: true, soft: true, reason: critical ? "window-exhausted" : "reserve-threshold", percent: percentValue, taskPercent, windows };
    }
    return {
      pool, blocked: false, soft: percentValue >= budget.chatgpt.softPercent, reason: percentValue >= budget.chatgpt.softPercent ? "soft-threshold" : "ok",
      percent: percentValue, taskPercent, windows,
    };
  }
  if (pool === "google-free") {
    return googlePoolState(ledger, now, budget, { ref, sessionID, taskStartedAt, critical });
  }
  return { pool: "free", blocked: false, soft: false, reason: "ok", percent: 0, taskPercent: 0 };
}

export function freeModelState(ledger, ref, now, budget) {
  const base = baseRef(ref);
  const limit = budget.free.requestLimits?.[base];
  if (!(finite(limit) && limit > 0)) return { blocked: false, soft: false, percent: 0, requests: 0, limit: undefined };
  const requests = ledger.events.filter((event) => event.kind === "step" && baseRef(event.model) === base &&
    finite(event.at) && event.at >= now - DAY).length;
  const used = clamp((requests / limit) * 100, 0, Infinity);
  return { blocked: used >= 100, soft: used >= budget.free.softPercent, percent: used, requests, limit };
}

export function taskMeterSummary(ledger, now, budget, { sessionID, taskStartedAt } = {}) {
  const go = poolState(ledger, "go", now, budget, { sessionID, taskStartedAt, critical: false });
  const chatgpt = poolState(ledger, "chatgpt", now, budget, { sessionID, taskStartedAt, critical: false });
  const google = poolState(ledger, "google-free", now, budget, { sessionID, taskStartedAt });
  return {
    go: { percent: round(go.percent), taskPercent: round(go.taskPercent), reason: go.reason, source: go.windows ? Object.values(go.windows)[0]?.source ?? "local" : "local" },
    chatgpt: {
      percent: chatgpt.percent === null ? null : round(chatgpt.percent),
      taskPercent: round(chatgpt.taskPercent), reason: chatgpt.reason,
      source: chatgpt.windows ? Object.values(chatgpt.windows)[0]?.source ?? "unknown" : "unknown",
    },
    google: {
      percent: round(google.percent), taskPercent: round(google.taskPercent), reason: google.reason,
      count: google.count, remaining: google.remaining, limit: google.limit,
      attestationUntil: google.attestationUntil ?? budget.googleFree.attestationUntil,
      resetsAt: google.windows?.daily?.resetsAt,
    },
  };
}

export function selectRoute(chain, {
  ledger, budget, now, sessionID, taskStartedAt, current, promptTokens = 0, estimatedOutputTokens = 2000,
  isEligible = () => true, isPremium = () => false, catalogCost = () => undefined,
  premiumBlocked = false, critical = false, excluded = [],
} = {}) {
  const seen = new Set();
  const skipped = [];
  const pools = {};
  let best;
  let index = 0;
  for (const ref of chain) {
    const base = baseRef(ref);
    if (seen.has(base)) continue;
    seen.add(base);
    const position = index++;
    if (excluded.some((item) => baseRef(item) === base || item === ref)) {
      skipped.push({ model: base, reason: "excluded" });
      continue;
    }
    if (!isEligible(ref)) {
      skipped.push({ model: base, reason: "ineligible" });
      continue;
    }
    const pool = poolOf(ref);
    const providerKey = pool === "free" ? "opencode" : pool === "go" ? "opencode-go" :
      pool === "chatgpt" ? "openai" : "google";
    if (cooldownActive(ledger, base, now) || cooldownActive(ledger, providerKey, now)) {
      skipped.push({ model: base, reason: "cooldown" });
      continue;
    }
    if (pool === "free") {
      const free = freeModelState(ledger, ref, now, budget);
      if (free.blocked) {
        skipped.push({ model: base, reason: "free-model-limit" });
        continue;
      }
    }
    const state = pools[pool === "google-free" ? base : pool] ??= poolState(ledger, pool, now, budget, { sessionID, taskStartedAt, critical, ref });
    if (state.blocked) {
      skipped.push({ model: base, reason: state.reason });
      continue;
    }
    const premium = !!isPremium(ref);
    if (premium && premiumBlocked) {
      skipped.push({ model: base, reason: "expensive-step-cap" });
      continue;
    }
    if (premium && state.soft && !critical) {
      skipped.push({ model: base, reason: "soft-threshold-premium" });
      continue;
    }
    const contextTokens = Math.max(0, promptTokens) + Math.max(0, estimatedOutputTokens);
    const rate = learnedRate(ledger, ref) ?? catalogCost(ref);
    let costPoints = 0;
    let switchingPoints = 0;
    if (pool !== "free" && pool !== "google-free" && finite(rate)) {
      const estimatedUsd = (rate * contextTokens) / 1_000_000;
      const reference = pool === "go" ? budget.go.monthlyUsd : Math.max(1, budget.go.monthlyUsd);
      const pressure = state.percent === null || state.percent === undefined ? 1 : 1 + Math.pow(clamp(state.percent, 0, 100) / 100, 2) * budget.score.pressureWeight;
      const softMultiplier = state.soft && !critical ? 3 : 1;
      costPoints = (estimatedUsd / reference) * budget.score.costWeight * pressure * softMultiplier;
      if (current && baseRef(current) !== base) {
        switchingPoints = (estimatedUsd / reference) * budget.score.switchCostWeight * pressure;
      }
    } else if ((pool === "free" || pool === "google-free") && current && baseRef(current) !== base && promptTokens > 0) {
      // Switching free routes loses prompt-cache reuse and costs a prefill; keep it cheap but non-zero.
      switchingPoints = 0.02 * (1 - Math.min(1, promptTokens / 200_000));
    }
    const outcomes = ledger.outcomes?.[base];
    const outcomePenalty = outcomes && outcomes.tasks >= budget.score.minSamples
      ? (outcomes.failed / Math.max(1, outcomes.tasks)) * budget.score.reworkWeight : 0;
    const premiumPenalty = premium && state.soft && !critical ? 1000 : 0;
    const score = position * budget.score.rankWeight + costPoints + switchingPoints + outcomePenalty + premiumPenalty;
    if (!best || score < best.score - 1e-9) {
      best = { ref, base, pool, score, premium, rank: position, costPoints, switchingPoints, poolState: state };
    }
  }
  return { selected: best?.ref, choice: best, skipped, pools };
}

export function fallbackOrder(chain, failedRef, status, { freeOnly = false } = {}) {
  const failedPool = poolOf(failedRef);
  const failedBase = baseRef(failedRef);
  const noPaid = (ref) => ["free", "google-free"].includes(poolOf(ref));
  const remaining = chain.filter((ref) => baseRef(ref) !== failedBase);
  if (failedPool !== "free" && failedPool !== "google-free") {
    if (status !== 429) return remaining;
    return [
      ...remaining.filter((ref) => poolOf(ref) !== poolOf(failedRef)),
      ...remaining.filter((ref) => poolOf(ref) === poolOf(failedRef)),
    ];
  }
  // A model-specific free-tier 429 is usually a request cap. Try all remaining
  // free-tier pools before touching a subscription, then the same pool.
  const free = remaining.filter(noPaid);
  const paid = remaining.filter((ref) => !noPaid(ref));
  return [...free, ...paid];
}

export function parseCodexHeaders(headers, now) {
  const get = (name) => {
    if (!headers) return undefined;
    if (typeof headers.get === "function") return headers.get(name) ?? undefined;
    const found = Object.keys(headers).find((key) => key.toLowerCase() === name);
    return found === undefined ? undefined : String(headers[found]);
  };
  const number = (name) => {
    const value = get(name);
    if (value === undefined || value === "") return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const windows = {};
  for (const [slot, slotName] of [["primary", "rolling"], ["secondary", "weekly"]]) {
    const used = number(`x-codex-${slot}-used-percent`);
    if (used === undefined) continue;
    const minutes = number(`x-codex-${slot}-window-minutes`);
    const resetAt = number(`x-codex-${slot}-reset-at`);
    const resetAfter = number(`x-codex-${slot}-reset-after-seconds`);
    const resetsAt = resetAt !== undefined ? resetAt * 1000 : resetAfter !== undefined ? now + resetAfter * 1000 : undefined;
    const window = minutes !== undefined && minutes >= 7 * 24 * 60 ? "weekly" : slotName;
    windows[window] = { percent: used, limited: used >= 100, resetsAt, windowMinutes: minutes, source: "response-header" };
  }
  return windows;
}

function usageObject(value) {
  if (!value || typeof value !== "object") return undefined;
  if (value.usage && typeof value.usage === "object") return value.usage;
  if (value.response?.usage && typeof value.response.usage === "object") return value.response.usage;
  if (value.usageMetadata && typeof value.usageMetadata === "object") return value.usageMetadata;
  if (value.message?.usage && typeof value.message.usage === "object") return value.message.usage;
  return undefined;
}

export function extractUsageFields(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  const opencode = usage.opencode && typeof usage.opencode === "object" ? usage.opencode : undefined;
  if (!opencode) return undefined;
  const sourceTokens = opencode.tokens ?? {};
  const cacheWrite = Number(sourceTokens.cache_write_5m ?? sourceTokens.cache_write_1h ?? sourceTokens.cache_write ?? 0) || 0;
  const tokens = sourceTokens.input !== undefined || sourceTokens.output !== undefined
    ? {
        input: Number(sourceTokens.input) || 0,
        output: Number(sourceTokens.output) || 0,
        reasoning: Number(sourceTokens.reasoning) || 0,
        cache: { read: Number(sourceTokens.cache_read) || 0, write: cacheWrite },
      }
    : undefined;
  const result = {
    allowance: Number.isFinite(Number(opencode.allowance)) ? Number(opencode.allowance) : undefined,
    billingSource: typeof opencode.billing_source === "string" ? opencode.billing_source : undefined,
    listCost: Number.isFinite(Number(opencode.list_cost)) ? Number(opencode.list_cost) : undefined,
    cost: Number.isFinite(Number(usage.cost)) ? Number(usage.cost) : undefined,
    tokens,
  };
  return result.allowance !== undefined || result.billingSource || result.listCost !== undefined || result.cost !== undefined || result.tokens
    ? result : undefined;
}

export function extractUsageFromBody(text) {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let last;
  const inspect = (value) => {
    const fields = extractUsageFields(usageObject(value));
    if (fields) last = fields;
  };
  try {
    const parsed = JSON.parse(text);
    const visit = (value, depth = 0) => {
      if (!value || typeof value !== "object" || depth > 8) return;
      if (usageObject(value)) inspect(value);
      if (depth < 4) for (const child of Object.values(value)) if (child && typeof child === "object") visit(child, depth + 1);
    };
    visit(parsed);
    return last;
  } catch {
    // SSE or newline-delimited JSON.
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try { inspect(JSON.parse(data)); } catch { /* partial or non-JSON event */ }
  }
  return last;
}

export function parseGoUsagePayload(payload) {
  const usage = payload?.usage ?? payload;
  if (!usage || typeof usage !== "object") return undefined;
  const read = (meter) => {
    if (!meter || !finite(meter.percent)) return undefined;
    const resetsAt = typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : meter.resetsAt;
    return { percent: clamp(meter.percent, 0, 100), limited: meter.status === "rate-limited" || meter.limited === true,
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined, source: "authoritative" };
  };
  const rolling = read(usage.rolling);
  const weekly = read(usage.weekly);
  const monthly = read(usage.monthly);
  if (!rolling && !weekly && !monthly) return undefined;
  return { ...(rolling ? { rolling } : {}), ...(weekly ? { weekly } : {}), ...(monthly ? { monthly } : {}) };
}

export function applyAuthoritativeLimits(ledger, data, sessionID, now) {
  if (!data || typeof data !== "object") return ledger;
  if (data.go) {
    for (const [window, meter] of Object.entries(data.go)) {
      if (!finite(meter?.percent)) continue;
      recordMeter(ledger, { at: now, sessionID, pool: "go", window, percent: meter.percent,
        limited: !!meter.limited, resetsAt: meter.resetsAt, source: meter.source ?? "authoritative" });
    }
  }
  return ledger;
}

export function compactThreshold(modelLimit, budget) {
  const window = Math.min(Number(modelLimit?.input) || Infinity, Number(modelLimit?.context) || Infinity);
  const share = Number.isFinite(window) ? Math.floor(window * budget.context.compactShare) : Infinity;
  return Math.min(budget.context.compactAfterTokens, share);
}

export function shouldCompact(estimate, modelLimit, budget, lastCompactionAt, stepsSinceCompaction, now) {
  if (!budget.context.autoCompact) return false;
  if (!finite(estimate) || estimate <= 0) return false;
  if (lastCompactionAt && now - lastCompactionAt < 60_000) return false;
  if (stepsSinceCompaction < budget.context.minStepsBetweenCompactions) return false;
  return estimate >= compactThreshold(modelLimit, budget);
}

export function truncateText(text, maxChars) {
  if (typeof text !== "string" || !(maxChars > 0) || text.length <= maxChars) return { text, truncated: false, omitted: 0 };
  const half = Math.floor(maxChars / 2);
  const omitted = text.length - maxChars;
  const clipped = `${text.slice(0, half)}\n[... ${omitted} characters omitted by adaptive routing; run a narrower command if needed ...]\n${text.slice(-half)}`;
  return { text: clipped, truncated: true, omitted };
}

export function trimToolResult(result, maxChars) {
  if (!result || typeof result !== "object") return { result, truncated: false, omitted: 0 };
  let changed = false;
  let omitted = 0;
  let truncated = false;
  const trimContent = (content) => {
    if (typeof content === "string") {
      const cut = truncateText(content, maxChars);
      if (cut.truncated) { changed = true; truncated = true; omitted += cut.omitted; }
      return cut.text;
    }
    if (!Array.isArray(content)) return content;
    return content.map((part) => {
      if (!part || part.type !== "text" || typeof part.text !== "string") return part;
      const cut = truncateText(part.text, maxChars);
      if (cut.truncated) { changed = true; truncated = true; omitted += cut.omitted; }
      return cut.truncated ? { ...part, text: cut.text } : part;
    });
  };
  const copy = { ...result };
  if (copy.content !== undefined) copy.content = trimContent(copy.content);
  if (copy.output && typeof copy.output === "object" && typeof copy.output.output === "string") {
    const cut = truncateText(copy.output.output, maxChars);
    if (cut.truncated) { changed = true; truncated = true; omitted += cut.omitted; copy.output = { ...copy.output, output: cut.text, truncated: true }; }
  }
  return { result: changed ? copy : result, truncated, omitted };
}

export function formatUsage(ledger, now, budget) {
  const go = poolState(ledger, "go", now, budget, {});
  const chatgpt = poolState(ledger, "chatgpt", now, budget, {});
  const fmt = (state) => {
    if (!state.windows) return `unknown${state.tokens5h ? ` (5h ${state.tokens5h} tokens estimated)` : ""}`;
    return Object.entries(state.windows)
      .map(([window, meter]) => `${window} ${round(meter.percent)}%${meter.limited ? " limited" : ""}${meter.source ? ` [${meter.source}]` : ""}`)
      .join(", ");
  };
  const rates = Object.entries(ledger.rates).map(([model, rate]) => {
    const value = learnedRate(ledger, model);
    return `${model}=${value === undefined ? "n/a" : round(value, 3)}/MTok (${rate.samples} sample${rate.samples === 1 ? "" : "s"})`;
  });
  const outcomes = Object.entries(ledger.outcomes).map(([model, stats]) => {
    const spent = ledger.events.filter((event) => event.kind === "allowance" && event.model === model)
      .reduce((sum, event) => sum + (Number(event.allowance) || 0), 0);
    const perSuccess = stats.passed > 0 && spent > 0 ? `, ${round(spent / stats.passed, 3)} allowance/success` : "";
    return `${model} ${stats.passed}/${stats.tasks} tasks${perSuccess}`;
  });
  const google = poolState(ledger, "google-free", now, budget, {});
  const instant = (value) => Number.isFinite(value) ? new Date(value).toISOString() : "none";
  const googleDetails = Object.entries(budget.googleFree.requestLimits).map(([model, limit]) => {
    const state = poolState(ledger, "google-free", now, budget, { ref: model });
    const cooldown = cooldownInfo(ledger, "google", now) ?? cooldownInfo(ledger, model, now);
    const cooldownText = cooldown ? `; cooldown until ${instant(cooldown.until)}` : "";
    return `${model} ${state.count}/${limit} (${state.reason}; ${state.remaining} left; resets ${instant(state.windows?.daily?.resetsAt)}; attestation ${instant(state.attestationUntil)}${cooldownText})`;
  }).join(", ");
  return [
    `Go: ${fmt(go)}${go.taskPercent ? `; task ${round(go.taskPercent)}%` : ""}${ledger.paidOverage?.go ? "; balance overage observed" : ""}`,
    `ChatGPT: ${fmt(chatgpt)}`,
    `Google Free: ${google.reason}${googleDetails ? `; ${googleDetails}` : ""}`,
    `Allowance rates: ${rates.join("; ") || "not observed yet (catalog estimates in use)"}`,
    `Outcomes: ${outcomes.join("; ") || "none recorded yet"}`,
  ].join("\n");
}

export function round(value, digits = 1) {
  if (!finite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export { HOUR, DAY };
