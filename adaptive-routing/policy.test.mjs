import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, candidates, models, permitted, permittedEndpoint, retryAfter, verifiedChatGPTMethod } from "./policy.mjs";
import { availabilityChain, escalationChain, privacyAllowed, contextFits, isContinuation } from "./policy.mjs";

test("ordinary work stays free; risk beats wording like 'quick'", () => {
  assert.equal(classify({ text: "Fix the typo in README.md" }), "routine");
  assert.equal(classify({ text: "Add a parser with tests" }), "engineering");
  assert.equal(classify({ text: "Quick fix: design the authentication and authorization architecture" }), "critical");
  assert.equal(classify({ text: "Prepare a detailed cross-service integration specification" }), "complex");
  assert.equal(classify({ text: "Continue", previous: "critical" }), "critical");
  assert.equal(classify({ text: "Use @context-engineering to trim the instructions" }), "routine");
  assert.equal(classify({ text: "Read the repo and map its structure" }), "explore");
});

test("availability fallback retains cost tier and minimum task capability", () => {
  assert.deepEqual(candidates("engineering", { publicWork: false }), [models.deepHigh]);
  assert.deepEqual(candidates("engineering", { publicWork: true }).slice(0, 3),
    [models.deepHigh, models.mimo, models.heliumLow]);
  assert.deepEqual(candidates("critical", { freeOnly: true, publicWork: false }), []);
  assert.deepEqual(candidates("critical", { freeOnly: true, publicWork: true }), [models.hydrogenHigh]);
  assert.equal(candidates("critical", {}).at(0), models.solHigh);
  assert.equal(candidates("escalated", {}).at(0), models.solMedium);
  assert.equal(candidates("review", { publicWork: true, implementer: models.deepHigh }).at(0), models.hydrogenHigh);
  assert.ok(!candidates("review", { publicWork: true, implementer: models.hydrogenHigh }).includes(models.hydrogenHigh));
});

test("unapproved, repriced, mis-authenticated and non-public routes fail closed", () => {
  const deep = { providerID: "opencode", id: "deepseek-v4.1-flash-free", modelID: "deepseek-v4.1-flash-free",
    type: "chat", cost: [{ input: 0, output: 0 }], capabilities: { tools: true }, enabled: true };
  const gpt = { ...deep, providerID: "openai", id: "gpt-6.2-sol", modelID: "gpt-6.2-sol", cost: [] };
  const google = { ...deep, providerID: "google", id: "gemini-4-hydrogen", modelID: "gemini-4-hydrogen" };
  assert.ok(permitted(deep, {}));
  assert.ok(!permitted({ ...deep, id: "other-free" }, {}));
  assert.ok(!permitted({ ...deep, modelID: "paid-alias" }, {}));
  assert.ok(!permitted({ ...deep, cost: [{ input: 0, output: 1 }] }, {}));
  assert.ok(!permitted(deep, { zenConnected: true }));
  assert.ok(!permitted(gpt, { openaiOAuth: false }));
  assert.ok(!permitted(gpt, { openaiOAuth: true, freeOnly: true }));
  assert.ok(permitted(gpt, { openaiOAuth: true }));
  assert.ok(!permitted(google, { googleKey: true, publicWork: false }));
  assert.ok(!permitted(google, { googleKey: false, publicWork: true }));
  assert.ok(permitted(google, { googleKey: true, publicWork: true }));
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
  assert.ok(!permittedEndpoint("opencode", "https://opencode.ai/inference/openai/v1/responses", "POST"));
  assert.ok(permittedEndpoint("google", "https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse", "POST"));
  assert.ok(!permittedEndpoint("google", "https://generativelanguage.googleapis.com/v1beta/cachedContents", "POST"));
  assert.ok(!permittedEndpoint("google", "https://generativelanguage.googleapis.com/v1beta/interactions?key=other", "POST"));
});

test("substantive availability fallback crosses free providers before subscription", () => {
  const refs = availabilityChain("engineering", { publicWork: true }, models.deepHigh);
  assert.ok(refs.indexOf(models.heliumMedium) < refs.indexOf(models.solMedium));
  assert.ok(!availabilityChain("engineering", { freeOnly: true }, models.deepHigh).some((ref) => ref.startsWith("openai/")));
  assert.deepEqual(availabilityChain("routine", { publicWork: false }, models.deepLow).slice(-1), [models.luna]);
});

test("capability escalation advances without returning from Sol high to Sol medium", () => {
  assert.equal(escalationChain("engineering", { publicWork: true }, models.deepHigh)[0], models.hydrogenHigh);
  assert.deepEqual(escalationChain("critical", {}, models.solHigh), [models.astraHigh]);
  assert.deepEqual(escalationChain("critical", {}, models.astraHigh), []);
  assert.ok(isContinuation("Continue with the previous fix"));
  assert.ok(!isContinuation("Add a separate test"));
});

test("independence excludes every known implementation family, and privacy cannot widen old sessions", () => {
  const chain = candidates("review", { publicWork: true, implementer: [models.deepHigh, models.heliumLow] });
  assert.ok(!chain.some((ref) => ref.startsWith("google/") || ref === models.deepHigh));
  assert.ok(privacyAllowed({ approvedAt: 100 }, { project: "p", approval: 100 }, "p"));
  assert.ok(!privacyAllowed({ approvedAt: 101 }, { project: "p", approval: 100 }, "p"));
  assert.ok(!privacyAllowed({ approvedAt: 100 }, { project: "p", approval: 100, private: true }, "p"));
  assert.ok(!privacyAllowed({ approvedAt: 100 }, { project: "other", approval: 100 }, "p"));
});

test("fallback rejects insufficient or unknown input capacity", () => {
  assert.ok(contextFits({ input: 50_000, context: 100_000 }, 25_000));
  assert.ok(!contextFits({ input: 50_000, context: 100_000 }, 49_000));
  assert.ok(!contextFits({}, 1));
});
