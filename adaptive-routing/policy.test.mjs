import { test } from "node:test";
import assert from "node:assert/strict";
import { base, classify, candidates, contextFits, escalationChain, family, isContinuation, isPremium, models,
  permitted, permittedEndpoint, retryAfter, verifiedChatGPTMethod } from "./policy.mjs";

test("cheapest-capable policy distinguishes SDLC work and keeps free mode outside Go", () => {
  assert.equal(classify({ text: "Use @debugging-and-error-recovery to diagnose this regression" }), "debug");
  assert.equal(classify({ text: "Review the authentication changes", agent: "general" }), "review");
  assert.equal(classify({ text: "Map the codebase", agent: "plan" }), "plan");
  assert.equal(candidates("engineering")[0], models.qwen);
  assert.equal(candidates("routine")[0], models.deepLow);
  assert.ok(candidates("engineering").includes(models.goDeepHigh));
  assert.equal(candidates("engineering", { freeOnly: true })[0], models.deepHigh);
  assert.ok(candidates("review", { implementer: ["opencode/deepseek-v4.1-flash-free"] })
    .every((ref) => !ref.includes("/deepseek-")));
});

test("Go accepts native inference endpoints without permitting direct API billing", () => {
  const go = { providerID: "opencode-go", id: "hy4-flash", modelID: "hy4-flash",
    enabled: true, type: "chat", capabilities: { tools: true }, cost: [{ input: 0.07, output: 0.281 }] };
  assert.ok(permitted(go, {}));
  assert.ok(!permitted(go, { freeOnly: true }));
  assert.ok(!permitted({ ...go, providerID: "openai" }, {}));
  const root = "https://opencode.ai/inference/go";
  assert.ok(permittedEndpoint("opencode-go", `${root}/openai/v1/responses`, "POST"));
  assert.ok(permittedEndpoint("opencode-go", `${root}/anthropic/v1/messages`, "POST"));
  assert.ok(permittedEndpoint("opencode-go", `${root}/google/v1beta/interactions?alt=sse`, "POST"));
  assert.ok(permittedEndpoint("opencode-go", "wss://opencode.ai/inference/go/openai/v1/responses", "WS"));
  assert.ok(!permittedEndpoint("opencode-go", `${root}/openai/v1/responses/compact`, "POST"));
  assert.ok(!permittedEndpoint("opencode-go", `${root}/openai/v1/responses?key=other`, "POST"));
});

test("ordinary work stays free; risk beats wording like 'quick'", () => {
  assert.equal(classify({ text: "Fix the typo in README.md" }), "routine");
  assert.equal(classify({ text: "Add a parser with tests" }), "engineering");
  assert.equal(classify({ text: "Quick fix: design the authentication and authorization architecture" }), "critical");
  assert.equal(classify({ text: "Prepare a detailed cross-service integration specification" }), "complex");
  assert.equal(classify({ text: "Continue", previous: "critical" }), "critical");
  assert.equal(classify({ text: "Use @context-engineering to trim the instructions" }), "routine");
  assert.equal(classify({ text: "Read the repo and map its structure" }), "explore");
});

test("critical intake uses a stronger tier ahead of the free availability fallback", () => {
  assert.equal(candidates("critical")[0], models.glmPro);
  assert.ok(candidates("critical").includes(models.solHigh));
  assert.equal(candidates("critical").at(-1), models.deepMax);
  assert.deepEqual(candidates("critical", { freeOnly: true }), [models.deepMax]);
});

test("unapproved, repriced, disabled and mis-authenticated routes are off", () => {
  const deep = { providerID: "opencode", id: "deepseek-v4.1-flash-free", modelID: "deepseek-v4.1-flash-free",
    type: "chat", cost: [{ input: 0, output: 0 }], capabilities: { tools: true }, enabled: true };
  const gpt = { ...deep, providerID: "openai", id: "gpt-6.2-sol", modelID: "gpt-6.2-sol", cost: [] };
  assert.ok(permitted(deep, {}));
  assert.ok(!permitted({ ...deep, id: "other-free" }, {}));
  assert.ok(!permitted({ ...deep, modelID: "paid-alias" }, {}));
  assert.ok(!permitted({ ...deep, cost: [{ input: 0, output: 1 }] }, {}));
  assert.ok(!permitted({ ...deep, enabled: false }, {}));
  assert.ok(!permitted(gpt, { openaiOAuth: false }));
  assert.ok(!permitted(gpt, { openaiOAuth: true, freeOnly: true }));
  assert.ok(permitted(gpt, { openaiOAuth: true }));
  assert.ok(!permitted({ ...gpt, cost: [{ input: 0.1, output: 0.5 }] }, { openaiOAuth: true }));
});

test("Retry-After supports delta-seconds and HTTP dates", () => {
  assert.equal(retryAfter("60", 1000), 61_000);
  assert.equal(retryAfter("Thu, 01 Jan 1970 00:02:00 GMT", 1000), 120_000);
  assert.equal(retryAfter("invalid", 1000), 0);
});

test("ChatGPT token sharing uses only the exact HTTPS Responses POST with the pinned OAuth bearer", () => {
  const connection = { id: "subscription", type: "credential", method: "oauth" };
  const credential = { type: "oauth", methodID: "chatgpt-token-sharing", access: "fixture-token" };
  const headers = new Headers({ authorization: "Bearer fixture-token" });
  const method = verifiedChatGPTMethod(connection, "subscription", credential, headers);
  const endpoint = "https://api.openai.com/v1/responses";
  assert.equal(method, "chatgpt-token-sharing");
  assert.ok(permittedEndpoint("openai", endpoint, "POST", method));
  assert.ok(!permittedEndpoint("openai", endpoint, "POST"));
  assert.ok(!permittedEndpoint("openai", endpoint, "GET", method));
  for (const url of [
    `${endpoint}/compact`, `${endpoint}?api_key=example`, `${endpoint}#fragment`, "wss://api.openai.com/v1/responses",
    "https://api.openai.com:444/v1/responses", "https://api.openai.com.example.com/v1/responses",
    "https://user@api.openai.com/v1/responses", "https://api.openai.com/v1/chat/completions",
  ]) assert.ok(!permittedEndpoint("openai", url, "POST", method), url);

  assert.equal(verifiedChatGPTMethod(connection, "another-account", credential, headers), undefined);
  assert.equal(verifiedChatGPTMethod({ ...connection, method: "key" }, "subscription", credential, headers), undefined);
  assert.equal(verifiedChatGPTMethod(connection, "subscription", { ...credential, type: "key" }, headers), undefined);
  assert.equal(verifiedChatGPTMethod(connection, "subscription", credential,
    new Headers({ authorization: "Bearer unexpected-key" })), undefined);
  assert.equal(verifiedChatGPTMethod(connection, "subscription", credential,
    new Headers({ authorization: "Bearer fixture-token", "openai-project": "other-project" })), undefined);
});

test("legacy ChatGPT OAuth and approved free transports keep separate endpoints", () => {
  const legacy = "chatgpt-browser";
  assert.ok(permittedEndpoint("openai", "https://chatgpt.com/backend-api/codex/responses", "POST", legacy));
  assert.ok(permittedEndpoint("openai", "wss://chatgpt.com/backend-api/codex/responses", "WS", legacy));
  assert.ok(!permittedEndpoint("openai", "https://api.openai.com/v1/responses", "POST", legacy));
  assert.ok(!permittedEndpoint("openai", "https://chatgpt.com/backend-api/other", "POST", legacy));
  assert.ok(permittedEndpoint("opencode", "https://opencode.ai/inference/openai/v1/chat/completions", "POST"));
  assert.ok(permittedEndpoint("opencode", "https://opencode.ai/inference/openai/v1/responses", "POST"));
  assert.ok(permittedEndpoint("google", "https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse", "POST"));
  assert.ok(!permittedEndpoint("google", "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent", "POST"));
  assert.ok(!permittedEndpoint("opencode", "https://opencode.ai/inference/go/openai/v1/responses", "POST"));
});

test("Google Free eligibility requires a future billing attestation and the configured connection", () => {
  const googleModel = {
    providerID: "google", id: "gemini-3.8-flash", modelID: "gemini-3.8-flash", enabled: true, type: "chat",
    cost: [{ input: 1.5, output: 7.5, cache: { read: 0.15, write: 0 } }], capabilities: { tools: true },
  };
  const future = Date.now() + 3600000;
  const settings = { googleFree: { enabled: true, attestationUntil: future, expectedCredential: "google-cred", activeCredential: "google-cred" } };
  assert.ok(permitted(googleModel, settings));
  assert.ok(permitted(googleModel, { ...settings, freeOnly: true }));
  assert.ok(!permitted(googleModel, { ...settings, googleFree: { ...settings.googleFree, enabled: false } }));
  assert.ok(!permitted(googleModel, { ...settings, googleFree: { ...settings.googleFree, attestationUntil: Date.now() - 1 } }));
  assert.ok(!permitted(googleModel, { ...settings, googleFree: { ...settings.googleFree, activeCredential: "other" } }));
  assert.ok(!permitted({ ...googleModel, id: "gemini-4-carbon", modelID: "gemini-4-carbon" }, settings));
  assert.ok(!permitted({ ...googleModel, enabled: false }, settings));
  assert.ok(!permitted({ providerID: "opencode-go", id: "qwen3.8-flash", modelID: "qwen3.8-flash", enabled: true,
    type: "chat", cost: [{ input: 0.07, output: 0.28 }], capabilities: { tools: true } }, { ...settings, freeOnly: true }));
});

test("Google Free lane exposes only the six approved models and exact Interactions endpoints", () => {
  const googleRefs = Object.values(models).filter((ref) => ref.startsWith("google/"));
  assert.deepEqual([...new Set(googleRefs.map(base))].sort(), [
    "google/gemini-3.1-flash-lite",
    "google/gemini-3.5-flash-lite",
    "google/gemini-3.6-flash",
    "google/gemini-3.8-flash",
    "google/gemini-4-hydrogen",
    "google/gemini-helium",
  ]);
  assert.ok(!googleRefs.some((ref) => /carbon|neon|3\.1-pro|deep-research|-latest|gemma/i.test(ref)));

  const google = "https://generativelanguage.googleapis.com";
  assert.ok(permittedEndpoint("google", `${google}/v1beta/interactions`, "POST"));
  assert.ok(permittedEndpoint("google", `${google}/v1beta/interactions?alt=sse`, "POST"));
  for (const address of [
    `${google}/v1beta/interactions?key=secret`, `${google}/v1beta/models/gemini-helium:generateContent`,
    `${google}/v1beta/interactions#fragment`, "wss://generativelanguage.googleapis.com/v1beta/interactions",
    `${google}:444/v1beta/interactions`, "https://generativelanguage.googleapis.com.example/v1beta/interactions",
    "https://user@generativelanguage.googleapis.com/v1beta/interactions",
  ]) assert.ok(!permittedEndpoint("google", address, "POST"), address);
  assert.ok(!permittedEndpoint("google", `${google}/v1beta/interactions`, "GET"));
  assert.equal(family("google/gemini-3.8-flash#medium"), "google");
  assert.equal(family("google/gemini-helium#high"), "google");
  assert.ok(isPremium("google/gemini-helium#high"));
  assert.ok(isPremium("google/gemini-4-hydrogen#high"));
  assert.ok(!isPremium("google/gemini-3.8-flash#medium"));
});

test("Google routing is disabled by default and changes task roles when verified", () => {
  assert.equal(candidates("engineering")[0], models.qwen);
  assert.equal(candidates("critical")[0], models.glmPro);

  const enabled = { googleFree: { enabled: true } };
  assert.equal(candidates("engineering", enabled)[0], models.google38);
  assert.equal(candidates("complex", enabled)[0], models.googleHelium);
  assert.equal(candidates("critical", enabled)[0], models.googleHydrogen);
  assert.equal(candidates("routine", enabled)[0], models.deepLow);
  assert.equal(candidates("routine", enabled)[3], models.google35Lite);
  assert.ok(!candidates("engineering", { googleFree: { enabled: false } }).includes(models.google38));
  assert.ok(candidates("review", { ...enabled, implementer: [models.google38] })
    .every((ref) => !ref.startsWith("google/")));
});

test("substantive availability fallback crosses free, Go and ChatGPT lanes", () => {
  const refs = candidates("engineering");
  assert.ok(refs.indexOf(models.goDeepHigh) < refs.indexOf(models.deepHigh));
  assert.ok(refs.indexOf(models.deepHigh) < refs.indexOf(models.luna));
  assert.ok(candidates("engineering", { freeOnly: true }).every((ref) => ref.startsWith("opencode/")));
});

test("capability escalation advances without returning from Sol high to Sol medium", () => {
  assert.equal(escalationChain("engineering", {}, models.deepHigh)[0], models.deepMax);
  assert.deepEqual(escalationChain("critical", {}, models.solHigh), [models.astraHigh]);
  assert.deepEqual(escalationChain("critical", {}, models.astraHigh), []);
  assert.ok(isContinuation("Continue with the previous fix"));
  assert.ok(!isContinuation("Add a separate test"));
});

test("independent review excludes implementation families even across providers", () => {
  const chain = candidates("review", { implementer: [models.goDeepHigh, models.goLuna, models.mimoPro] });
  assert.ok(chain.length > 0);
  assert.ok(!chain.some((ref) => /\/(?:deepseek-|gpt-|mimo-)/.test(ref)));
});

test("fallback rejects insufficient or unknown input capacity", () => {
  assert.ok(contextFits({ input: 50_000, context: 100_000 }, 25_000));
  assert.ok(!contextFits({ input: 50_000, context: 100_000 }, 49_000));
  assert.ok(!contextFits({}, 1));
});
