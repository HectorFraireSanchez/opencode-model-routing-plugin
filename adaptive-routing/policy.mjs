const zen = "opencode/";
const go = "opencode-go/";
const gpt = "openai/";
const google = "google/";

export const models = Object.freeze({
  deepLow: `${zen}deepseek-v4.1-flash-free#low`,
  deepHigh: `${zen}deepseek-v4.1-flash-free#high`,
  deepMax: `${zen}deepseek-v4.1-flash-free#max`,
  mimo: `${zen}mimo-v2.6-flash-free`,
  nemotron: `${zen}nemotron-3.5-lightning-free`,
  hyFree: `${zen}hy4-flash-free#high`,
  museFree: `${zen}muse-ember-1.1-free#medium`,
  subqFree: `${zen}subq-savant-1.4-free#high`,
  hyQuick: `${go}hy4-flash#none`,
  hyHigh: `${go}hy4-flash#high`,
  goDeepLow: `${go}deepseek-v4.1-flash#low`,
  goDeepHigh: `${go}deepseek-v4.1-flash#high`,
  deepPro: `${go}deepseek-v4-pro#high`,
  mimoGo: `${go}mimo-v2.6-flash`,
  mimoPro: `${go}mimo-v2.6-pro`,
  qwen: `${go}qwen3.8-flash#medium`,
  qwenMax: `${go}qwen4-max#high`,
  glmLow: `${go}glm-5.3-flash#low`,
  glmHigh: `${go}glm-5.3-flash#high`,
  glmPro: `${go}glm-5.4#high`,
  kimi: `${go}kimi-k3.1-pro#high`,
  haiku: `${go}claude-haiku-5-5#medium`,
  haikuHigh: `${go}claude-haiku-5-5#high`,
  goLuna: `${go}gpt-6-luna#medium`,
  argon: `${go}gemini-4-argon#medium`,
  luna: `${gpt}gpt-6-luna#low`,
  solMedium: `${gpt}gpt-6.2-sol#medium`,
  solHigh: `${gpt}gpt-6.2-sol#high`,
  astraHigh: `${gpt}gpt-6.3-astra#high`,
  googleHelium: `${google}gemini-helium#high`,
  googleHydrogen: `${google}gemini-4-hydrogen#high`,
  google38: `${google}gemini-3.8-flash#medium`,
  google36: `${google}gemini-3.6-flash#medium`,
  google35Lite: `${google}gemini-3.5-flash-lite#low`,
  google31Lite: `${google}gemini-3.1-flash-lite#low`,
});

export const base = (ref = "") => ref.split("#")[0];
export const modelKey = ({ providerID, id, variant }) => `${providerID}/${id}${variant ? `#${variant}` : ""}`;
export function modelRef(ref) {
  const [name, variant] = ref.split("#");
  const slash = name.indexOf("/");
  return { providerID: name.slice(0, slash), id: name.slice(slash + 1), ...(variant && { variant }) };
}

const allowlist = new Set(Object.values(models).map(base));
export const googleFreeBases = new Set(Object.values(models).filter((ref) => ref.startsWith(google)).map(base));

export function permitted(model, { openaiOAuth, freeOnly, googleFree }, now = Date.now()) {
  const ref = base(modelKey(model));
  if (!allowlist.has(ref) || model.modelID !== model.id || !model.enabled ||
      model.type !== "chat" || model.status === "deprecated" || !model.capabilities?.tools) return false;
  if (ref.startsWith(google)) return !!(googleFree?.enabled && googleFree?.expectedCredential &&
    googleFree?.activeCredential === googleFree.expectedCredential &&
    googleFree?.attestationUntil && new Date(googleFree.attestationUntil).getTime() > now &&
    googleFreeBases.has(ref));
  if (ref.startsWith(gpt)) return !freeOnly && openaiOAuth && model.cost.length === 0;
  if (ref.startsWith(go)) return !freeOnly;
  return model.cost.length > 0 && model.cost.every(({ input, output, cache }) =>
    input === 0 && output === 0 && (cache?.read ?? 0) === 0 && (cache?.write ?? 0) === 0);
}

export function verifiedChatGPTMethod(connection, pinnedID, credential, headers) {
  if (connection?.type !== "credential" || connection.id !== pinnedID || connection.method !== "oauth" ||
      credential?.type !== "oauth" || !credential.access ||
      headers.get("authorization") !== `Bearer ${credential.access}` ||
      ["openai-organization", "openai-project", "x-api-key"].some((name) => headers.has(name))) return undefined;
  return credential.methodID;
}

export function permittedEndpoint(providerID, address, method, chatGPTMethod) {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  if (url.username || url.password || url.hash) return false;

  // OpenCode's Sign in with ChatGPT and legacy Codex OAuth use distinct transports.
  // https://github.com/anomalyco/opencode/blob/v2.6.4/packages/core/src/plugin/provider/chatgpt.ts
  if (providerID === "openai") {
    if (chatGPTMethod === "chatgpt-token-sharing") {
      return method === "POST" && url.href === "https://api.openai.com/v1/responses";
    }
    if (chatGPTMethod === "chatgpt-browser" || chatGPTMethod === "chatgpt-headless") {
      const scheme = method === "WS" ? "wss" : "https";
      return (method === "WS" || method === "POST") && url.href === `${scheme}://chatgpt.com/backend-api/codex/responses`;
    }
    return false;
  }
  if (providerID === "google") {
    const endpoint = `${url.pathname}${url.search}`;
    return method === "POST" && url.origin === "https://generativelanguage.googleapis.com" &&
      ["/v1beta/interactions", "/v1beta/interactions?alt=sse"].includes(endpoint);
  }
  if (!["opencode", "opencode-go"].includes(providerID)) return false;
  const path = providerID === "opencode-go" ? "/inference/go" : "/inference";
  const openai = `${path}/openai/v1`;
  if (method === "WS") return url.href === `wss://opencode.ai${openai}/responses`;
  if (method !== "POST" || url.origin !== "https://opencode.ai") return false;
  const endpoint = `${url.pathname}${url.search}`;
  if ([`${openai}/chat/completions`, `${openai}/responses`].includes(endpoint)) return true;
  if (providerID !== "opencode-go") return false;
  const interactions = `${path}/google/v1beta/interactions`;
  return [`${path}/anthropic/v1/messages`, interactions, `${interactions}?alt=sse`].includes(endpoint);
}

export function classify({ text = "", agent, previous, media = false, skills = [] }) {
  if (isContinuation(text) && previous) return previous;
  const hints = [text, ...skills].join("\n");
  if (/\b(?:review|adversarial verification|doubt-driven-development|code-review-and-quality)\b/i.test(hints) && !/\b(?:implement|build|add)\b/i.test(text)) return "review";
  if (/\b(?:architecture|architectural|security-and-hardening|security-sensitive|authentication|authori[sz]ation|concurrency|race condition|data integrity|irreversible|production migration)\b/i.test(hints)) return "critical";
  if (media || /\b(?:screenshot|visual verification|pixel-perfect|multimodal)\b/i.test(hints)) return "visual";
  if (/\b(?:complex|difficult|cross-service|cross-system|multi-service|significant integration)\b/i.test(hints)) return "complex";
  if (/\b(?:debug|diagnose|root cause|regression|debugging-and-error-recovery)\b/i.test(hints)) return "debug";
  if (agent === "plan" || /\b(?:design spec|spec-driven-development|planning-and-task-breakdown|idea-refine|interview-me|implementation plan)\b/i.test(hints)) return "plan";
  if (/\b(?:verify|run the tests|rerun the checks|validate the fix)\b/i.test(text) && !/\b(?:implement|build|add|fix the bug)\b/i.test(text)) return "verify";
  if (/\b(?:typo|spelling|documentation-only|routine git|context-engineering|readme|changelog)\b/i.test(hints) && !/\b(?:implement|refactor|integration|test suite)\b/i.test(text)) return "routine";
  if (/\b(?:focused fix|narrow fix|small technical decision)\b/i.test(hints)) return "focused";
  if (agent === "explore" || /\b(?:explore|map|summari[sz]e|list|extract|locate|find)\b.{0,65}\b(?:repo(?:sitory)?|files?|codebase|structure|symbols?|logs?)\b/i.test(hints)) return "explore";
  if (agent === "general") return "subagent";
  return "engineering";
}

export function skillPhase(id) {
  const phase = classify({ skills: [id] });
  // Workflow and implementation skills can apply at any phase. Use their
  // checkpoints to report a phase change rather than guessing from their name.
  return ["plan", "debug", "review", "critical"].includes(phase) ? phase : undefined;
}

export function isContinuation(text) {
  return /^\s*(?:(?:yes|ok(?:ay)?|go ahead|keep going|try again)[.!]?\s*$|(?:continue|resume|proceed)(?:\s+with\b|[.!]?\s*$))/i.test(text);
}

export function family(ref) {
  const { providerID, id } = modelRef(base(ref));
  if (providerID === "openai" || id.startsWith("gpt-")) return "openai";
  if (providerID === "google" || id.startsWith("gemini-")) return "google";
  // Match free and paid copies, including across providers.
  return id.split(/[-\d]/)[0];
}

const m = models;
const visualGo = [m.haiku, m.mimoGo, m.goLuna, m.qwen, m.argon];
const visualFree = [m.museFree, m.mimo, m.subqFree, m.hyFree, m.deepHigh];
const goRoutes = {
  routine: [m.hyQuick, m.goDeepLow, m.glmLow],
  focused: [m.hyHigh, m.goDeepLow, m.haiku],
  engineering: [m.qwen, m.goDeepHigh, m.glmHigh, m.haiku],
  explore: [m.hyQuick, m.mimoGo, m.glmLow],
  subagent: [m.haiku, m.qwen, m.goDeepHigh],
  plan: [m.qwen, m.goDeepHigh, m.glmHigh, m.kimi],
  debug: [m.qwen, m.goDeepHigh, m.glmHigh, m.deepPro],
  verify: [m.hyHigh, m.goDeepHigh, m.haiku],
  complex: [m.goDeepHigh, m.qwen, m.mimoPro, m.deepPro, m.glmPro, m.qwenMax, m.kimi, m.argon],
  critical: [m.glmPro, m.qwenMax, m.kimi, m.argon],
  review: [m.haikuHigh, m.glmPro, m.kimi, m.qwenMax, m.mimoPro, m.argon],
  visual: visualGo,
  multimodal: visualGo,
};
const freeRoutes = {
  routine: [m.deepLow, m.nemotron, m.hyFree],
  focused: [m.deepLow, m.hyFree, m.mimo],
  engineering: [m.deepHigh, m.hyFree, m.mimo, m.subqFree],
  explore: [m.nemotron, m.deepLow, m.subqFree, m.mimo],
  subagent: [m.mimo, m.deepHigh, m.hyFree, m.subqFree],
  plan: [m.deepHigh, m.hyFree, m.subqFree, m.mimo],
  debug: [m.deepHigh, m.hyFree, m.subqFree, m.mimo],
  verify: [m.deepHigh, m.hyFree, m.mimo],
  complex: [m.deepMax, m.subqFree, m.museFree, m.mimo],
  critical: [m.deepMax],
  review: [m.hyFree, m.deepHigh, m.subqFree, m.museFree, m.mimo],
  visual: visualFree,
  multimodal: visualFree,
};

const googleRoutes = {
  routine: [m.google35Lite, m.google31Lite],
  focused: [m.google35Lite, m.google31Lite],
  engineering: [m.google38, m.google36],
  explore: [m.google35Lite, m.google31Lite],
  subagent: [m.google35Lite],
  plan: [m.google38],
  debug: [m.google38, m.google36],
  verify: [m.google36, m.google35Lite, m.google31Lite],
  complex: [m.googleHelium],
  critical: [m.googleHydrogen],
  review: [m.googleHydrogen, m.googleHelium, m.google38, m.google36, m.google35Lite, m.google31Lite],
  visual: [m.google35Lite, m.google31Lite, m.google38, m.google36, m.googleHydrogen, m.googleHelium],
  multimodal: [m.google35Lite, m.google31Lite, m.google38, m.google36, m.googleHydrogen, m.googleHelium],
};

const goFirst = new Set(["engineering", "subagent", "plan", "debug", "complex", "critical"]);

export function candidates(task, { freeOnly = false, implementer = [], googleFree } = {}) {
  const free = freeRoutes[task] ?? [];
  const google = googleFree?.enabled ? googleRoutes[task] ?? [] : [];
  const direct = task === "critical" ? [m.solHigh, m.astraHigh] :
    ["complex", "review", "debug", "visual", "multimodal"].includes(task) ? [m.solMedium] : [m.luna];
  // A promotion does not make a model a suitable starting point for high-stakes work.
  const goModels = goRoutes[task] ?? [];
  const chain = freeOnly ? (goFirst.has(task) ? [...google, ...free] : [...free, ...google]) :
    task === "critical" ? [...google, ...goModels, ...direct, ...free] :
    goFirst.has(task) ? [...google, ...goModels, ...free, ...direct] : [...free, ...google, ...goModels, ...direct];
  const families = new Set(implementer.map(family));
  return task === "review" ? chain.filter((ref) => !families.has(family(ref))) : chain;
}

export function escalationChain(task, settings, selected) {
  const steps = settings.freeOnly ? [m.deepMax, m.hyFree, m.subqFree, m.museFree] : task === "critical"
    ? [m.glmPro, m.qwenMax, m.kimi, m.argon, m.solHigh, m.astraHigh]
    : [m.deepMax, m.qwen, m.goDeepHigh, m.deepPro, m.glmPro, m.qwenMax, m.kimi, m.argon, m.solHigh, m.astraHigh];
  if (settings.freeOnly && task === "critical") return [];
  return steps.slice(steps.indexOf(selected) + 1);
}

export function contextFits(limit, estimate) {
  const capacity = Math.min(limit?.input ?? Infinity, limit?.context ?? Infinity);
  return Number.isFinite(capacity) && estimate + Math.max(4096, Math.ceil(estimate * 0.15)) <= capacity;
}

export function retryAfter(value, now = Date.now()) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return now + Number(value) * 1000;
  return Math.max(0, Date.parse(value) || 0);
}

// High-capability models are useful for difficult reasoning and risk decisions,
// but should not silently own an entire long task.
const premiumModels = new Set([
  m.deepPro, m.glmPro, m.qwenMax, m.kimi, m.argon, m.solMedium, m.solHigh, m.astraHigh, m.googleHelium, m.googleHydrogen,
].map(base));

export function isPremium(ref = "") {
  return premiumModels.has(base(ref));
}

export function isVerificationCommand(command) {
  if (typeof command !== "string" || !command.trim()) return false;
  return /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun|node|npx|pytest|python\s+-m\s+pytest|cargo|go|dotnet|mvn|gradle|make|just|ruff|eslint|tsc|vitest|jest|playwright)\b.*\b(?:test|tests|check|lint|build|typecheck|type-check|compile|verify|tsc|vitest|jest)\b|\b(?:pytest|vitest|jest|playwright\s+test)\b/i.test(command);
}
