import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import router from "./index.js";
import { base, modelKey, modelRef, models } from "./policy.mjs";
import { emptyLedger, recordMeter, recordStep } from "./usage.mjs";

async function fixture(t, refs, { budget, googleFree, googleConnection = { type: "credential", method: "key", id: "fixture-google" },
  ledger: initialLedger, defaultModel: configured, current, limits, compact } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "routing-adaptive-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = new Map();
  if (initialLedger) storage.set("usage/ledger-v1", structuredClone(initialLedger));
  const hooks = new Map();
  const recorded = [];
  const synthetic = [];
  const compactCalls = [];
  const defaultModel = configured ?? modelRef(base(models.deepHigh));
  const info = { model: current ? modelRef(current) : defaultModel };
  const inventory = refs.map((ref) => {
    const providerID = modelRef(base(ref)).providerID;
    return {
      ...modelRef(base(ref)), modelID: modelRef(ref).id, enabled: true, type: "chat", capabilities: { tools: true, input: ["text"] },
      cost: ref.startsWith("openai/") ? [] : ["opencode-go", "google"].includes(providerID)
        ? [{ input: providerID === "google" ? 1.5 : 0.3, output: providerID === "google" ? 7.5 : 1.2,
            cache: { read: providerID === "google" ? 0.15 : 0.03, write: 0 } }]
        : [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      limit: { input: 200_000, context: 200_000 }, variants: Object.values(models)
        .filter((item) => base(item) === base(ref)).map((item) => ({ id: modelRef(item).variant })),
    };
  });
  const queue = [];
  let wake;
  async function* subscribe({ signal }) {
    while (!signal.aborted) {
      if (queue.length) { yield queue.shift(); continue; }
      await new Promise((resolve) => { wake = resolve; });
    }
  }
  const emit = (type, data) => {
    queue.push({ type, data: { sessionID: "fixture", ...data } });
    const resolve = wake; wake = undefined; resolve?.();
  };
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  let checkpoint;
  let routeCommand;
  const switchModel = async ({ model }) => {
    info.model = model;
    recorded.push({ type: "model-switched", id: `selection-${recorded.length}` });
  };
  const dispose = await router.setup({
    options: { stateDirectory: directory, chatGPTCredential: "fixture-oauth",
      ...(googleFree ? { googleFree } : {}), ...(budget ? { budget } : {}) },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, structuredClone(value)),
      remove: async (key) => storage.delete(key),
    },
    integration: { connection: { active: async (id) => id === "openai"
      ? { type: "credential", method: "oauth", id: "fixture-oauth" }
      : id === "google" ? (typeof googleConnection === "function" ? googleConnection() : googleConnection) ?? undefined
        : undefined } },
    experimental: limits ? { usage: { limits } } : {},
    model: { list: async () => ({ data: structuredClone(inventory) }), default: async () => structuredClone(defaultModel) },
    session: {
      hook: async (name, handler) => hooks.set(name, handler),
      get: async () => structuredClone(info),
      context: async () => [{ type: "user", text: "fixture prompt" }, ...recorded],
      list: async () => ({ data: [] }),
      switchModel,
      synthetic: async ({ text }) => { synthetic.push(text); return text; },
      compact: async ({ sessionID }) => {
        compactCalls.push(sessionID);
        if (compact) await compact(sessionID);
        return { id: "compact-fixture" };
      },
    },
    agent: { get: async () => ({ data: { id: "build" } }) },
    tool: {
      hook: async (name, handler) => hooks.set(name, handler),
      transform: async (register) => register({ add: (tool) => { checkpoint = tool.execute; } }),
    },
    command: { transform: async (register) => register({ add: (command) => { routeCommand = command.execute; } }) },
    event: { subscribe },
  });
  t.after(dispose);
  const call = async (name, event = {}) => {
    const payload = event.sessionID ? event : { sessionID: "fixture", ...event };
    return hooks.get(name)(payload);
  };
  return {
    call, emit, tick, selected: () => modelKey(info.model), select: (ref) => switchModel({ model: modelRef(ref) }),
    admit: (text) => call("prompt", { prompt: { text } }),
    mark: (outcome, extra = {}) => checkpoint({ outcome, ...extra }, { sessionID: "fixture" }),
    command: (text) => routeCommand({ sessionID: "fixture", prompt: { text } }),
    compactCalls, synthetic, log: () => readFile(join(directory, "routing.jsonl"), "utf8"),
    ledger: () => storage.get("usage/ledger-v1"),
  };
}

test("real Go allowance consumption feeds rates and the per-task cap falls back automatically", async (t) => {
  const { admit, call, tick, selected, ledger, log } = await fixture(t,
    [models.qwen, models.deepHigh, models.hyFree, models.luna],
    { budget: { go: { monthlyUsd: 1, softPercent: 70, hardPercent: 90, taskSharePercent: 5 } } });
  await admit("Implement a parser with tests");
  assert.equal(selected(), models.qwen);
  const response = new Response(JSON.stringify({ usage: {
    prompt_tokens: 10, completion_tokens: 2, cost: 0,
    opencode: { billing_source: "go", list_cost: 0.02, allowance: 0.2,
      tokens: { input: 1000, output: 100, reasoning: 0, cache_read: 0, cache_write_5m: 0 } },
  } }), { status: 200, headers: { "content-type": "application/json" } });
  await call("http.response", { model: modelRef(models.qwen), kind: "primary", response });
  await tick(20);
  const current = await ledger();
  assert.ok(current.events.some((event) => event.kind === "allowance" && event.allowance === 0.2));
  assert.ok(current.rates[base(models.qwen)].samples === 1);
  assert.ok(current.rates[base(models.qwen)].allowance === 0.2);
  await assert.rejects(call("model.request", { model: modelRef(models.qwen), kind: "primary" }),
    /paused \(task-share-cap\)/);
  // The next step sees the task's Go cap exceeded and reroutes to free automatically.
  await call("experimental.step", { first: false, messages: [] });
  assert.equal(selected(), models.deepHigh);
  const records = (await log()).trim().split("\n").map(JSON.parse);
  assert.ok(records.some((event) => event.event === "route" && event.reason === "auto-budget-guard" &&
    event.cause === "task-share-cap" && event.model === models.deepHigh));
  assert.ok(records.some((event) => event.event === "auto-reroute" && event.skipReason === "task-share-cap"));
});

test("a long high-risk task is capped for expensive models and downgraded between steps", async (t) => {
  const { admit, call, emit, tick, selected, log } = await fixture(t,
    [models.glmPro, models.qwenMax, models.solHigh, models.deepMax, models.deepHigh],
    { budget: { taskExpensiveSteps: 2 } });
  await admit("Design the authentication and authorization architecture");
  assert.equal(selected(), models.glmPro);
  for (let i = 0; i < 2; i++) {
    emit("session.step.started", { assistantMessageID: `msg_${i}`, agent: "build", model: modelRef(models.glmPro), started: i });
  }
  await tick(20);
  await call("experimental.step", { first: false, messages: [] });
  assert.equal(selected(), models.deepMax);
  const records = (await log()).trim().split("\n").map(JSON.parse);
  assert.ok(records.some((event) => event.event === "route" && event.reason === "expensive-step-cap" &&
    event.cause === "expensive-step-cap" && event.model === models.deepMax));
});

test("routine verification switches to the economical verification route and returns after an edit", async (t) => {
  const { admit, call, selected, log } = await fixture(t,
    [models.deepLow, models.deepHigh, models.qwen, models.hyFree]);
  await admit("Fix the typo in README.md");
  assert.equal(selected(), models.deepLow);
  await call("execute.after", { tool: "shell", status: "completed", input: { command: "npm test" },
    result: { content: [{ type: "text", text: "ok" }], metadata: { exitCode: 0 } } });
  assert.equal(selected(), models.deepHigh);
  await call("execute.after", { tool: "edit", status: "completed", input: { filePath: "README.md" },
    result: { content: [{ type: "text", text: "edited" }], metadata: {} } });
  assert.equal(selected(), models.deepLow);
  await call("execute.after", { tool: "shell", status: "completed", input: { command: "npm test" },
    result: { content: [{ type: "text", text: "ok again" }], metadata: { exitCode: 0 } } });
  assert.equal(selected(), models.deepHigh, "automatic verification can revisit a phase within the switch budget");
  const records = (await log()).trim().split("\n").map(JSON.parse);
  assert.ok(records.some((event) => event.event === "auto-reassess" && event.reason === "verification-passed"));
  assert.ok(records.some((event) => event.event === "route" && event.reason === "reassess-verification" &&
    event.model === models.deepHigh));
});

test("a failed verification command automatically moves to the debugging route", async (t) => {
  const { admit, call, selected, log } = await fixture(t, [models.deepLow, models.deepHigh, models.qwen]);
  await admit("Fix the typo in README.md");
  assert.equal(selected(), models.deepLow);
  await call("execute.after", { tool: "shell", status: "completed", input: { command: "npm test" },
    result: { content: [{ type: "text", text: "1 failing" }], metadata: { exitCode: 1 } } });
  assert.equal(selected(), models.qwen);
  const records = (await log()).trim().split("\n").map(JSON.parse);
  assert.ok(records.some((event) => event.event === "auto-reassess" && event.reason === "verification-failed"));
});

test("context guards block repeated reads and skills, trim shell output, and reset after an edit", async (t) => {
  const { admit, call, log } = await fixture(t, [models.deepLow, models.deepHigh, models.hyFree],
    { budget: { context: { maxRepeatedToolCalls: 2, maxToolOutputChars: 100 } } });
  await admit("Fix the typo in README.md");
  for (let i = 0; i < 2; i++) {
    await call("execute.before", { tool: "read", input: { filePath: "src/app.ts", offset: 0, limit: 100 } });
  }
  await assert.rejects(call("execute.before", { tool: "read", input: { filePath: "src/app.ts", offset: 0, limit: 100 } }),
    /repeated identical exploration/);
  await call("execute.after", { tool: "edit", status: "completed", input: { filePath: "src/app.ts" },
    result: { content: [{ type: "text", text: "ok" }], metadata: {} } });
  await call("execute.before", { tool: "read", input: { filePath: "src/app.ts", offset: 0, limit: 100 } });
  await call("execute.after", { tool: "skill", status: "completed", input: { id: "using-agent-skills" },
    result: { content: [{ type: "text", text: "loaded" }], metadata: {} } });
  await assert.rejects(call("execute.before", { tool: "skill", input: { id: "using-agent-skills" } }),
    /already loaded in this task/);
  const event = { sessionID: "fixture", tool: "shell", status: "completed", input: { command: "cat big.log" },
    result: { content: [{ type: "text", text: "x".repeat(5000) }], metadata: { exitCode: 0 } } };
  await call("execute.after", event);
  assert.ok(event.result.content[0].text.length < 1000);
  assert.match(event.result.content[0].text, /characters omitted/);
  const records = (await log()).trim().split("\n").map(JSON.parse);
  assert.ok(records.some((record) => record.event === "tool-blocked" && record.reason === "repeated-exploration"));
  assert.ok(records.some((record) => record.event === "tool-blocked" && record.reason === "redundant-skill-load"));
  assert.ok(records.some((record) => record.event === "context-trimmed" && record.reason === "large-shell-output"));
  assert.ok(!(await log()).includes("src/app.ts"));
});

test("adaptive compaction is requested after tool work and scoped handoffs reroute and compact", async (t) => {
  const { admit, call, emit, tick, selected, compactCalls, command, log, mark } = await fixture(t,
    [models.deepLow, models.deepHigh, models.hyFree, models.qwen],
    { budget: { context: { compactAfterTokens: 16000, compactShare: 0.55, minStepsBetweenCompactions: 1 } } });
  await admit("Fix the typo in README.md");
  emit("session.step.started", { assistantMessageID: "msg_1", agent: "build", model: modelRef(models.deepLow), started: 0 });
  await tick(10);
  await call("execute.after", { tool: "read", status: "completed", input: { filePath: "README.md" },
    result: { content: [{ type: "text", text: "y".repeat(500) }], metadata: {} } });
  assert.equal(compactCalls.length, 1);
  await call("execute.after", { tool: "read", status: "completed", input: { filePath: "README.md" },
    result: { content: [{ type: "text", text: "y".repeat(500) }], metadata: {} } });
  assert.equal(compactCalls.length, 1);
  const result = (await mark("handoff", { phase: "verify", reason: "phase-change",
    justification: "Finish verification in a fresh economical context." })).content;
  assert.match(result, /Scoped handoff requested/);
  assert.equal(compactCalls.length, 2);
  assert.equal(selected(), models.deepHigh);
  const records = (await log()).trim().split("\n").map(JSON.parse);
  assert.ok(records.some((event) => event.event === "compaction-request" && event.reason === "context-economics"));
  assert.ok(records.some((event) => event.event === "handoff" && event.phase === "verify"));
  assert.ok(records.some((event) => event.event === "route" && event.reason === "handoff-phase" && event.model === models.deepHigh));
  await command("usage");
});

test("manual pins, free profile, authoritative limits, and ChatGPT response headers are honored", async (t) => {
  let limits = { data: { go: { monthly: { percent: 95, limited: false, resetsAt: Date.now() + 3600000 } } } };
  const { admit, call, command, tick, selected, select, ledger } = await fixture(t,
    [models.qwen, models.glmPro, models.solHigh, models.deepHigh, models.deepMax, models.hyFree],
    { limits: async () => limits, budget: { taskExpensiveSteps: 2 } });
  await admit("Implement a parser with tests");
  assert.equal(selected(), models.deepHigh, "non-critical Go route is skipped at the reserve threshold");
  const stored = await ledger();
  assert.equal(stored.meters.go.monthly.percent, 95);
  assert.ok(stored.meters.go.monthly.source === "authoritative");
  await command("free");
  await admit("Design the authentication and authorization architecture");
  assert.equal(selected(), models.deepMax);
  await select(models.qwen);
  await assert.rejects(admit("Implement another parser"), /selected model is off/);
  await command("auto");
  await admit("Implement a parser with tests");
  assert.equal(selected(), models.deepHigh);
  // A ChatGPT window at 100% is observed from response headers and skipped on the next route.
  const response = new Response("{}", { status: 200, headers: {
    "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(Math.floor((Date.now() + 3600000) / 1000)),
  } });
  await call("http.response", { model: modelRef(models.solHigh), kind: "primary", response });
  await tick(20);
  const after = await ledger();
  assert.equal(after.meters.chatgpt.rolling.percent, 100);
  const goResponse = new Response("{}", { status: 429, headers: {} });
  await call("http.response", { model: modelRef(models.qwen), kind: "primary", response: goResponse });
  await tick(20);
  await admit("Design the authentication and authorization architecture");
  assert.equal(selected(), models.deepMax);
  // Pinning keeps an explicit selection even when its pool is over a soft threshold or premium cap.
  await select(models.glmPro);
  await command("pin");
  await admit("Design the authentication and authorization architecture");
  assert.equal(selected(), models.glmPro);
  await call("model.request", { model: modelRef(models.glmPro), kind: "primary" });
  await call("experimental.step", { first: false, messages: [] });
  assert.equal(selected(), models.glmPro);
});

test("a Go response reporting balance billing pauses automatic Go routing immediately", async (t) => {
  const { admit, call, tick, selected, ledger } = await fixture(t,
    [models.qwen, models.deepHigh, models.hyFree]);
  await admit("Implement a parser with tests");
  assert.equal(selected(), models.qwen);
  const response = new Response(JSON.stringify({ usage: {
    prompt_tokens: 1000, completion_tokens: 100, cost: 0.004,
    opencode: { billing_source: "balance", list_cost: 0.02, allowance: 0.015,
      tokens: { input: 1000, output: 100, reasoning: 0, cache_read: 0, cache_write_5m: 0 } },
  } }), { status: 200, headers: { "content-type": "application/json" } });
  await call("http.response", { model: modelRef(models.qwen), kind: "primary", response });
  await tick(20);
  assert.ok((await ledger()).paidOverage.go);
  await assert.rejects(call("model.request", { model: modelRef(models.qwen), kind: "primary" }),
    /paused \(paid-overage-observed\)/);
  await call("experimental.step", { first: false, messages: [] });
  assert.equal(selected(), models.deepHigh);
});

test("provider failures persist cooldowns and a free 429 tries free alternatives first", async (t) => {
  const { admit, call, tick, selected, ledger } = await fixture(t,
    [models.deepLow, models.hyFree, models.hyQuick, models.luna]);
  await admit("Fix the typo in README.md");
  assert.equal(selected(), models.deepLow);
  const response = new Response("{}", { status: 503, headers: {} });
  await call("http.response", { model: modelRef(models.deepLow), kind: "primary", response });
  await tick(20);
  const stored = await ledger();
  assert.equal(stored.cooldowns[base(models.deepLow)].until > Date.now(), true);
  assert.equal(stored.cooldowns.opencode, undefined);
  // A new task still has the other free models available; the provider was not cooled.
  await admit("Fix another typo in README.md");
  assert.equal(selected(), models.hyFree);
  await call("retry", { model: modelRef(models.hyFree), error: { status: 429, type: "provider.rate-limit" }, attempt: 2 });
  assert.equal(selected(), models.hyQuick, "remaining free alternatives are tried before a subscription pool");
});

test("audit logs record route factors, cache behavior and usage without prompts or justifications", async (t) => {
  const { admit, call, emit, tick, mark, log } = await fixture(t,
    [models.deepLow, models.qwen, models.deepHigh, models.hyFree],
    { budget: { context: { maxToolOutputChars: 1000 } } });
  await admit("Fix the typo in README.md SECRET_PROMPT_TOKEN");
  await mark("passed", { justification: "SECRET_JUSTIFICATION_TOKEN" });
  await call("experimental.step", { first: false, messages: [] });
  emit("session.step.started", { assistantMessageID: "msg_obs", agent: "build", model: modelRef(models.qwen), started: 0 });
  emit("session.step.ended", { assistantMessageID: "msg_obs", finish: "stop", cost: 0.012,
    tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 9000, write: 100 } } });
  await tick(30);
  const text = await log();
  assert.ok(!text.includes("SECRET_PROMPT_TOKEN"));
  assert.ok(!text.includes("SECRET_JUSTIFICATION_TOKEN"));
  const records = text.trim().split("\n").map(JSON.parse);
  const route = records.find((event) => event.event === "route");
  assert.equal(route.reasoning, "low");
  assert.equal(typeof route.estimate, "number");
  assert.ok(route.budget.go && route.budget.chatgpt);
  assert.ok(route.budget.google);
  assert.ok(Array.isArray(route.skipped));
  const execution = records.find((event) => event.event === "execution");
  assert.equal(execution.reasoning, "medium");
  assert.equal(execution.cacheReadRatio, 0.891);
  assert.equal(execution.cost, 0.012);
});

test("Google Free models participate in task routing, free mode, caps, and auxiliary guards", async (t) => {
  const attestationUntil = new Date(Date.now() + 86400000).toISOString();
  const { admit, call, command, emit, selected, tick } = await fixture(t,
    [models.google38, models.google35Lite, models.googleHydrogen, models.qwen, models.deepHigh],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: attestationUntil, connection: "fixture-google" },
      budget: { googleFree: { requestLimits: { "google/gemini-3.8-flash": 5, "google/gemini-3.5-flash-lite": 100 } } } });
  await admit("Implement a parser with tests");
  assert.equal(selected(), models.google38);
  for (let i = 0; i < 5; i++) {
    emit("session.step.started", { assistantMessageID: `g${i}`, agent: "build", model: modelRef(models.google38), started: i });
    emit("session.step.ended", { assistantMessageID: `g${i}`, finish: "tool-calls", tokens: { input: 100, output: 10 } });
    await tick(2);
  }
  await admit("Continue implementing a parser with tests");
  assert.equal(selected(), models.qwen, "daily task cap moves the next task to the next authorized lane");

  await command("free");
  await admit("Design the authentication and authorization architecture");
  assert.equal(selected(), models.googleHydrogen, "free mode includes verified Google Free capacity");

  await command("auto");
  await admit("Fix the typo in README.md");
  assert.equal(selected(), models.deepLow ?? models.google35Lite, "routine work still starts with an OpenCode free model");
  await assert.rejects(call("model.request", { model: modelRef(models.google38), kind: "compaction" }), /auxiliary/);
});

test("Google Free requires both a future attestation and the expected active connection", async (t) => {
  const expired = await fixture(t, [models.google38, models.qwen], {
    googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() - 1000).toISOString(),
      connection: "fixture-google" } });
  await expired.admit("Implement a parser");
  assert.equal(expired.selected(), models.qwen);

  const missing = await fixture(t, [models.google38, models.qwen], {
    googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" }, googleConnection: null });
  await missing.admit("Implement a parser");
  assert.equal(missing.selected(), models.qwen);
});

test("free profile reroutes when a Google model reaches its task cap mid-task", async (t) => {
  const { admit, call, command, emit, selected, tick } = await fixture(t,
    [models.google38, models.hyFree],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" },
      budget: { googleFree: { requestLimits: { "google/gemini-3.8-flash": 5 } } } });
  await command("free");
  await admit("Implement a parser with tests");
  assert.equal(selected(), models.google38);
  for (let i = 0; i < 5; i++) {
    emit("session.step.started", { assistantMessageID: `fg${i}`, agent: "build", model: modelRef(models.google38), started: i });
    emit("session.step.ended", { assistantMessageID: `fg${i}`, finish: "tool-calls", tokens: { input: 10, output: 1 } });
    await tick(2);
  }
  await call("experimental.step", { first: false, messages: [] });
  assert.equal(selected(), models.hyFree, "free profile still applies Google pool caps between steps");
});

test("Google 429 respects Retry-After and falls back to an authorized non-Google route", async (t) => {
  const { admit, call, tick, selected, ledger } = await fixture(t,
    [models.google38, models.qwen],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" } });
  await admit("Implement a parser");
  assert.equal(selected(), models.google38);
  const response = new Response("{}", { status: 429, headers: { "retry-after": "30" } });
  await call("http.response", { model: modelRef(models.google38), kind: "primary", response });
  await tick(10);
  const stored = await ledger();
  assert.ok(stored.cooldowns.google);
  assert.ok(stored.cooldowns.google.until > Date.now());
  const retryEvent = { sessionID: "fixture", model: modelRef(models.google38),
    error: { status: 429, type: "provider.rate-limit" }, attempt: 2 };
  await call("retry", retryEvent);
  assert.equal(retryEvent.decision.retry, true);
  assert.equal(selected(), models.qwen);
});

test("Google task-share cap reroutes before the daily hard limit", async (t) => {
  const { admit, call, emit, selected, tick, log } = await fixture(t,
    [models.google38, models.qwen],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" },
      budget: { googleFree: { taskSharePercent: 5, requestLimits: { "google/gemini-3.8-flash": 100 } } } });
  await admit("Implement a parser");
  assert.equal(selected(), models.google38);
  for (let i = 0; i < 6; i++) {
    emit("session.step.started", { assistantMessageID: `ts${i}`, agent: "build", model: modelRef(models.google38), started: i });
    emit("session.step.ended", { assistantMessageID: `ts${i}`, finish: "tool-calls", tokens: { input: 10, output: 1 } });
    await tick(2);
  }
  await call("experimental.step", { first: false, messages: [] });
  assert.equal(selected(), models.qwen);
  const records = (await log()).trim().split("\n").map(JSON.parse);
  assert.ok(records.some((event) => event.event === "auto-reroute" && event.skipReason === "task-share-cap"));
});

test("a pinned Google selection survives cap pressure and stays eligible for primary requests", async (t) => {
  const { admit, call, command, emit, selected, tick } = await fixture(t,
    [models.google38, models.qwen],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" },
      budget: { googleFree: { taskSharePercent: 1, requestLimits: { "google/gemini-3.8-flash": 100 } } } });
  await admit("Implement a parser");
  await command("pin");
  for (let i = 0; i < 3; i++) {
    emit("session.step.started", { assistantMessageID: `pin${i}`, agent: "build", model: modelRef(models.google38), started: i });
    emit("session.step.ended", { assistantMessageID: `pin${i}`, finish: "tool-calls", tokens: { input: 10, output: 1 } });
    await tick(2);
  }
  await call("experimental.step", { first: false, messages: [] });
  assert.equal(selected(), models.google38, "manual pin supersedes automatic budget switching");
  await call("model.request", { model: modelRef(models.google38), kind: "primary" });
});

test("free profile rejects paid providers while allowing verified Google Free", async (t) => {
  const { admit, call, command, selected } = await fixture(t,
    [models.google38, models.luna],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" } });
  await command("free");
  await admit("Implement a parser");
  assert.equal(selected(), models.google38);
  await assert.rejects(call("model.request", { model: modelRef(models.luna), kind: "primary" }), /eligible/);
  await call("model.request", { model: modelRef(models.google38), kind: "primary" });
});

test("Google request guard evaluates the requested model's cap, not the pool's worst model", async (t) => {
  const { admit, call, emit, tick, ledger, selected } = await fixture(t, [models.google35Lite, models.qwen], {
    googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" },
    budget: { googleFree: { requestLimits: { "google/gemini-3.8-flash": 5, "google/gemini-3.5-flash-lite": 100 } } },
  });
  await admit("Fix a typo in README.md");
  assert.equal((await selected()), models.google35Lite);
  for (let i = 0; i < 5; i++) {
    emit("session.step.started", { assistantMessageID: `gc${i}`, agent: "build", model: modelRef(models.google38), started: i });
    emit("session.step.ended", { assistantMessageID: `gc${i}`, finish: "tool-calls", tokens: { input: 10, output: 1 } });
    await tick(2);
  }
  assert.equal((await ledger()).events.filter((event) => event.kind === "step" && event.model === base(models.google38)).length, 5);
  await call("model.request", { model: modelRef(models.google35Lite), kind: "primary" });
});

test("Google lane recovers when the expected connection returns", async (t) => {
  let activeGoogle = { type: "credential", method: "key", id: "wrong-google" };
  const { admit, selected, command, synthetic } = await fixture(t,
    [models.google38, models.qwen],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" }, googleConnection: () => activeGoogle });
  await admit("Implement a parser");
  assert.equal(selected(), models.qwen, "mismatched connection disables the lane");
  activeGoogle = { type: "credential", method: "key", id: "fixture-google" };
  await admit("Implement another parser");
  assert.equal(selected(), models.google38, "restored connection re-enables the lane");
  await command("status");
  assert.match(synthetic.join("\n"), /Google Free: enabled/);
});

test("Google status and usage expose daily capacity without logging repository content", async (t) => {
  const { admit, command, emit, synthetic, tick, log } = await fixture(t,
    [models.google38, models.qwen, models.deepHigh],
    { googleFree: { enabled: true, billingDisabledVerifiedUntil: new Date(Date.now() + 86400000).toISOString(),
      connection: "fixture-google" }, budget: { googleFree: { requestLimits: { "google/gemini-3.8-flash": 15 } } } });
  await admit("Implement parser containing PRIVATE_REPO_MARKER");
  for (let i = 0; i < 3; i++) {
    emit("session.step.started", { assistantMessageID: `gs${i}`, agent: "build", model: modelRef(models.google38), started: i });
    emit("session.step.ended", { assistantMessageID: `gs${i}`, finish: "tool-calls", tokens: { input: 100, output: 10 } });
    await tick(2);
  }
  await command("status");
  await command("usage");
  const reports = synthetic.join("\n");
  assert.match(reports, /Google Free: enabled/);
  assert.match(reports, /google\/gemini-3\.8-flash 3\/15/);
  assert.match(reports, /12 left/);
  assert.match(reports, /resets /);
  assert.match(reports, /attestation /);
  assert.ok(!reports.includes("PRIVATE_REPO_MARKER"));
  const audit = await log();
  assert.ok(!audit.includes("PRIVATE_REPO_MARKER"));
  const route = audit.trim().split("\n").map(JSON.parse).find((event) => event.event === "route");
  assert.equal(route.billing, "google-free");
});
