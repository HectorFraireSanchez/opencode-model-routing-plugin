import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import router from "./index.js";
import { base, modelKey, modelRef, models } from "./policy.mjs";

async function fixture(t, refs, { defaultModel: configured, current } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "routing-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = new Map();
  const hooks = new Map();
  const recorded = [];
  const defaultModel = configured ?? modelRef(base(models.deepHigh));
  const info = { model: current ? modelRef(current) : defaultModel };
  const inventory = refs.map((ref) => ({
    ...modelRef(base(ref)), modelID: modelRef(ref).id, enabled: true, type: "chat", capabilities: { tools: true, input: ["text"] },
    cost: ref.startsWith("openai/") ? [] : [{ input: 0, output: 0 }],
    limit: { context: 200_000 }, variants: Object.values(models).filter((item) => base(item) === base(ref))
      .map((item) => ({ id: modelRef(item).variant })),
  }));
  let checkpoint;
  let routeCommand;
  const switchModel = async ({ model }) => {
    info.model = model;
    recorded.push({ type: "model-switched", id: `selection-${recorded.length}` });
  };
  const dispose = await router.setup({
    options: { stateDirectory: directory, chatGPTCredential: "fixture-oauth" },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    integration: { connection: { active: async (id) => id === "openai"
      ? { type: "credential", method: "oauth", id: "fixture-oauth" } : undefined } },
    model: { list: async () => ({ data: inventory }), default: async () => defaultModel },
    session: {
      hook: async (name, handler) => hooks.set(name, handler),
      get: async () => structuredClone(info),
      context: async () => structuredClone(recorded),
      switchModel,
      synthetic: async ({ text }) => text,
    },
    tool: {
      hook: async (name, handler) => hooks.set(name, handler),
      transform: async (register) => register({ add: (tool) => { checkpoint = tool.execute; } }),
    },
    command: { transform: async (register) => register({ add: (command) => { routeCommand = command.execute; } }) },
    event: { async *subscribe() {} },
  });
  t.after(dispose);
  const call = (name, event) => hooks.get(name)({ sessionID: "fixture", ...event });
  return {
    call, selected: () => modelKey(info.model), select: (ref) => switchModel({ model: modelRef(ref) }),
    admit: (text) => call("prompt", { prompt: { text } }),
    mark: (outcome) => checkpoint({ outcome }, { sessionID: "fixture" }),
    command: (text) => routeCommand({ sessionID: "fixture", prompt: { text } }),
  };
}

test("verified work resets to the lowest tier after bounded escalation across continuation", async (t) => {
  const { admit, mark, selected } = await fixture(t, [models.deepHigh, models.qwen, models.deepPro, models.glmPro, models.solHigh]);
  await admit("Implement a parser with tests");
  assert.equal(selected(), models.qwen);
  assert.match((await mark("failed")).content, /targeted retry/);
  await admit("Continue with the previous fix");
  assert.match((await mark("failed")).content, /opencode-go\/deepseek-v4-pro#high/);
  assert.match((await mark("blocked")).content, /opencode-go\/glm-5\.4#high/);
  await admit("Continue");
  assert.match((await mark("review-unresolved")).content, /gpt-6\.2-sol#high/);
  assert.match((await mark("blocked")).content, /budget exhausted/);
  await mark("passed");
  await admit("Implement a different parser with tests");
  assert.equal(selected(), models.qwen);
});

test("shared Go quota falls through to ChatGPT while off-list models remain in the catalog", async (t) => {
  const unused = "opencode-go/other-model";
  const { admit, call, command, selected, select } = await fixture(t,
    [models.glmPro, models.qwenMax, models.solHigh, models.deepHigh, unused]);
  await admit("Design the authentication architecture");
  assert.equal(selected(), models.glmPro);
  await call("retry", { model: modelRef(models.glmPro), error: { status: 429 }, attempt: 2 });
  assert.equal(selected(), models.solHigh);
  await call("retry", { model: modelRef(models.solHigh), error: { status: 429 }, attempt: 3 });
  assert.equal(selected(), models.deepMax);
  await command("free");
  await assert.rejects(call("model.request", { model: modelRef(models.glmPro), kind: "primary" }), /eligible/);
  await select(unused);
  await assert.rejects(admit("Use this model for the task"), /selected model is off/);
});

test("loading a specialized skill can change the next step without overriding pins", async (t) => {
  const { admit, call, command, selected, select } = await fixture(t, [models.deepLow, models.hyFree, models.glmPro]);
  await admit("Fix a typo");
  assert.equal(selected(), models.deepLow);
  await call("execute.after", { tool: "skill", status: "completed", input: { id: "security-and-hardening" } });
  assert.equal(selected(), models.glmPro);
  await select(models.deepLow);
  await command("pin");
  await call("execute.after", { tool: "skill", status: "completed", input: { id: "code-review-and-quality" } });
  assert.equal(selected(), models.deepLow);
});

test("fallback never returns to a failed verification tier or switches after a tool starts", async (t) => {
  const { admit, mark, call, selected } = await fixture(t, [models.qwen, models.deepPro, models.deepHigh]);
  await admit("Implement a parser");
  await mark("blocked");
  assert.equal(selected(), models.deepPro);
  await call("context", { system: [], messages: [], tools: {} });
  await call("execute.before", { tool: "edit" });
  await call("retry", { model: modelRef(models.deepPro), error: { status: 503 }, attempt: 2 });
  assert.equal(selected(), models.deepPro);
  await call("context", { system: [], messages: [], tools: {} });
  await call("retry", { model: modelRef(models.deepPro), error: { status: 503 }, attempt: 2 });
  assert.equal(selected(), models.deepHigh);
});

test("manual effort is preserved until auto or free clears the pin", async (t) => {
  const { admit, command, selected, select } = await fixture(t, [models.deepHigh, models.qwen]);
  await select(models.deepLow);
  await admit("Implement a parser");
  assert.equal(selected(), models.deepLow);
  await command("auto");
  await admit("Implement a lexer");
  assert.equal(selected(), models.qwen);
  await command("free");
  await admit("Implement validation");
  assert.equal(selected(), models.deepHigh);
});

test("a default model reference in editor shape is not treated as a manual pin", async (t) => {
  const { admit, selected } = await fixture(t, [models.qwen, models.deepHigh], {
    defaultModel: { providerID: "opencode-go", modelID: "qwen3.8-flash", variant: "medium" },
    current: models.qwen,
  });
  await admit("Implement a parser");
  assert.equal(selected(), models.qwen);
});
