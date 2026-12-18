import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import router from "./index.js";
import { base, modelKey, modelRef, models } from "./policy.mjs";

test("a task can progress through three tiers across continue, then new work returns to DeepSeek", async () => {
  const directory = await mkdtemp(join(tmpdir(), "routing-test-"));
  const storage = new Map();
  const hooks = new Map();
  const recorded = [];
  const info = { projectID: "global", location: { directory }, time: { created: Date.now() } };
  const inventory = [models.deepHigh, models.solMedium, models.astraMedium].map((ref) => ({
    ...modelRef(base(ref)), modelID: modelRef(ref).id, enabled: true, capabilities: { tools: true, input: ["text"] },
    cost: ref.startsWith("openai/") ? [] : [{ input: 0, output: 0 }],
    limit: { context: 200_000 }, variants: Object.values(models).filter((item) => base(item) === base(ref))
      .map((item) => ({ id: modelRef(item).variant })),
  }));
  let checkpoint;
  const dispose = await router.setup({
    options: { stateDirectory: directory, chatGPTCredential: "fixture-oauth" },
    location: { project: { id: "global" }, directory },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    integration: { connection: { active: async (id) => id === "openai" ? { method: "oauth", id: "fixture-oauth" } : undefined } },
    model: { list: async () => ({ data: inventory }), transform: async () => {} },
    session: {
      hook: async (name, handler) => hooks.set(name, handler),
      get: async () => structuredClone(info),
      context: async () => structuredClone(recorded),
      switchModel: async ({ model }) => {
        info.model = model;
        recorded.push({ type: "model-switched", id: `selection-${recorded.length}` });
      },
    },
    tool: {
      hook: async () => {},
      transform: async (register) => register({ add: (tool) => { checkpoint = tool.execute; } }),
    },
    command: { transform: async () => {} },
    event: { async *subscribe() {} },
  });
  const admit = (text) => hooks.get("prompt")({ sessionID: "fixture", prompt: { text } });
  const mark = (outcome) => checkpoint({ outcome }, { sessionID: "fixture" });
  try {
    await admit("Implement a parser with tests");
    assert.equal(modelKey(info.model), models.deepHigh);
    assert.match((await mark("failed")).content, /targeted retry/);
    await admit("Continue with the previous fix");
    assert.match((await mark("failed")).content, /gpt-6\.2-sol#medium/);
    assert.match((await mark("blocked")).content, /gpt-6\.2-sol#high/);
    await admit("Continue");
    assert.match((await mark("review-unresolved")).content, /gpt-6\.3-astra#medium/);
    assert.match((await mark("blocked")).content, /budget exhausted/);
    await mark("passed");
    await admit("Implement a different parser with tests");
    assert.equal(modelKey(info.model), models.deepHigh);
  } finally {
    dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
