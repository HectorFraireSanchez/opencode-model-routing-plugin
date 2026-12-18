const zen = "opencode/";
const google = "google/";
const gpt = "openai/";

export const models = Object.freeze({
  deepLow: `${zen}deepseek-v4.1-flash-free#low`,
  deepHigh: `${zen}deepseek-v4.1-flash-free#high`,
  mimo: `${zen}mimo-v2.6-flash-free`,
  nemotron: `${zen}nemotron-3.5-lightning-free`,
  lite: `${google}gemini-3.5-flash-lite#low`,
  heliumLow: `${google}gemini-helium#low`,
  heliumMedium: `${google}gemini-helium#medium`,
  flashMedium: `${google}gemini-3.8-flash#medium`,
  flashHigh: `${google}gemini-3.8-flash#high`,
  hydrogenMedium: `${google}gemini-4-hydrogen#medium`,
  hydrogenHigh: `${google}gemini-4-hydrogen#high`,
  luna: `${gpt}gpt-6-luna#low`,
  solLow: `${gpt}gpt-6.2-sol#low`,
  solMedium: `${gpt}gpt-6.2-sol#medium`,
  solHigh: `${gpt}gpt-6.2-sol#high`,
  astraMedium: `${gpt}gpt-6.3-astra#medium`,
  astraHigh: `${gpt}gpt-6.3-astra#high`,
});

export const base = (ref = "") => ref.split("#")[0];
export const modelKey = ({ providerID, id, variant }) => `${providerID}/${id}${variant ? `#${variant}` : ""}`;
export function modelRef(ref) {
  const [name, variant] = ref.split("#");
  const slash = name.indexOf("/");
  return { providerID: name.slice(0, slash), id: name.slice(slash + 1), ...(variant && { variant }) };
}

const allowlist = new Set(Object.values(models).map(base));
const publicOnly = (ref) => ref.startsWith(google) || ref === models.mimo || ref === models.nemotron;

export function permitted(model, { zenConnected, openaiOAuth, googleKey, freeOnly, publicWork }) {
  const ref = modelKey(model);
  if (!allowlist.has(ref) || model.modelID !== model.id || !model.enabled ||
      model.status === "deprecated" || !model.capabilities?.tools) return false;
  if (publicWork === false && publicOnly(ref)) return false;
  if (ref.startsWith(gpt)) return !freeOnly && openaiOAuth && model.cost.length === 0;
  if (ref.startsWith(google)) return googleKey;
  return !zenConnected && model.cost.length > 0 && model.cost.every(({ input, output, cache }) =>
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
  if (method !== "POST") return false;
  if (providerID === "opencode") return url.href === "https://opencode.ai/inference/openai/v1/chat/completions";
  if (providerID === "google") {
    const endpoint = "https://generativelanguage.googleapis.com/v1beta/interactions";
    return url.href === endpoint || url.href === `${endpoint}?alt=sse`;
  }
  return false;
}

export function classify({ text = "", agent, previous, media = false }) {
  if (isContinuation(text) && previous) return previous;
  if (/\b(?:architecture|architectural|security-sensitive|authentication|authori[sz]ation|cryptograph\w*|concurrency|race condition|data integrity|irreversible|production migration)\b/i.test(text)) return "critical";
  if (/\b(?:review|adversarial verification|doubt-driven-development|code-review-and-quality)\b/i.test(text) && !/\b(?:implement|build|add)\b/i.test(text)) return "review";
  if (media || /\b(?:screenshot|visual verification|pixel-perfect|multimodal)\b/i.test(text)) return "visual";
  if (/\b(?:complex|difficult|cross-service|cross-system|multi-service|significant integration|design spec)\b/i.test(text)) return "complex";
  if (/\b(?:typo|spelling|documentation-only|routine git|context-engineering|readme|changelog)\b/i.test(text) && !/\b(?:implement|refactor|integration|test suite)\b/i.test(text)) return "routine";
  if (/\b(?:focused fix|narrow fix|small technical decision)\b/i.test(text)) return "focused";
  if (agent === "explore" || /\b(?:explore|map|summari[sz]e|list|extract|locate|find)\b.{0,65}\b(?:repo(?:sitory)?|files?|codebase|structure|symbols?|logs?)\b/i.test(text)) return "explore";
  if (agent === "general") return "subagent";
  return "engineering";
}

export function isContinuation(text) {
  return /^\s*(?:(?:yes|ok(?:ay)?|go ahead|keep going|try again)[.!]?\s*$|(?:continue|resume|proceed)(?:\s+with\b|[.!]?\s*$))/i.test(text);
}

export function family(ref) {
  const b = base(ref);
  if (b.startsWith(google)) return "gemini";
  if (b.startsWith(gpt)) return "openai";
  return b;
}

export function candidates(task, { freeOnly = false, publicWork = false, implementer = "" } = {}) {
  const m = models;
  const chains = {
    explore: [m.nemotron, m.lite, m.deepLow],
    routine: [m.deepLow, m.lite, m.mimo],
    engineering: [m.deepHigh, m.mimo, m.heliumLow, m.flashMedium],
    subagent: [m.heliumLow, m.deepHigh, m.mimo, m.flashMedium],
    focused: [m.deepLow, m.heliumLow, m.mimo],
    multimodal: [m.flashMedium, m.hydrogenHigh],
    visual: [m.flashMedium, m.hydrogenHigh, m.deepHigh],
    review: [m.hydrogenHigh, m.deepHigh, m.mimo, m.solMedium],
    complex: freeOnly ? [m.hydrogenMedium, m.flashHigh] : [m.solMedium, m.hydrogenMedium, m.flashHigh],
    critical: freeOnly ? [m.hydrogenHigh] : [m.solHigh, m.astraHigh],
    escalated: freeOnly ? [m.hydrogenHigh, m.flashHigh] : [m.solMedium, m.hydrogenHigh, m.flashHigh],
    "escalated-critical": freeOnly ? [m.hydrogenHigh] : [m.solHigh, m.astraHigh],
    exceptional: freeOnly ? [m.hydrogenHigh] : [m.astraMedium, m.solHigh],
    "exceptional-critical": freeOnly ? [m.hydrogenHigh] : [m.astraHigh, m.solHigh],
  };
  const families = new Set([implementer].flat().filter(Boolean).map(family));
  return (chains[task] ?? []).filter((ref) => (!freeOnly || !ref.startsWith(gpt)) &&
    (publicWork || !publicOnly(ref)) && (task !== "review" || !families.has(family(ref))));
}

export function availabilityChain(task, settings, selected = "") {
  const m = models;
  const free = candidates(task, { ...settings, freeOnly: true });
  if (settings.publicWork && ["engineering", "subagent"].includes(task)) {
    const helium = free.indexOf(m.heliumLow);
    if (helium >= 0) free[helium] = m.heliumMedium;
  }
  if (settings.freeOnly) return free;
  const small = ["routine", "explore"].includes(task);
  const subscription = small ? [m.luna] : task === "focused" ? [m.solLow] :
    ["engineering", "subagent", "visual", "multimodal"].includes(task) ? [m.solMedium] :
    candidates(task, settings).filter((ref) => ref.startsWith(gpt));
  // An availability failure on a high-risk task must not lower its minimum capability.
  if (task === "critical" && selected.startsWith(gpt)) return subscription;
  return [...free, ...subscription];
}

export function escalationChain(task, settings, selected) {
  const m = models;
  const critical = task === "critical";
  const free = settings.publicWork ? [m.hydrogenHigh] : [];
  const steps = critical ? (settings.freeOnly ? free : [m.solHigh, m.astraHigh]) :
    [...free, m.solMedium, m.solHigh, m.astraMedium, m.astraHigh];
  const index = steps.indexOf(selected);
  return steps.slice(index + 1).filter((ref) => (!settings.freeOnly || !ref.startsWith(gpt)));
}

export function contextFits(limit, estimate) {
  const capacity = Math.min(limit?.input ?? Infinity, limit?.context ?? Infinity);
  return Number.isFinite(capacity) && estimate + Math.max(4096, Math.ceil(estimate * 0.15)) <= capacity;
}

export function privacyAllowed(preference, scope, project) {
  return !!preference?.approvedAt && scope?.project === project &&
    scope.approval === preference.approvedAt && !scope.private;
}

export function retryAfter(value, now = Date.now()) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return now + Number(value) * 1000;
  return Math.max(0, Date.parse(value) || 0);
}
