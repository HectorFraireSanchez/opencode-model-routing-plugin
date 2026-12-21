import { appendFileSync, statSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { base, candidates, classify, contextFits, escalationChain, family, isContinuation, isPremium,
  isVerificationCommand, modelKey, modelRef, models, permitted, permittedEndpoint, retryAfter, skillPhase,
  verifiedChatGPTMethod } from "./policy.mjs";
import { applyAuthoritativeLimits, baseRef, catalogRate, cooldownInfo, emptyLedger, extractUsageFromBody,
  fallbackOrder, formatUsage, mergeLedger, normalizeBudget, parseCodexHeaders, poolOf, poolState, pruneLedger,
  recordAllowance, recordCooldown, recordMeter, recordOutcome, recordStep, round, selectRoute, shouldCompact,
  taskMeterSummary, trimToolResult } from "./usage.mjs";

const profiles = new Set(["auto", "free", "manual"]);
const profileKey = "routing-profile-v2";
const ledgerKey = "usage/ledger-v1";
const unbox = (value) => value?.data ?? value;
const unavailable = (error) =>
  [401, 402, 403, 404, 408, 429, 500, 502, 503, 504].includes(error.status) ||
  /^provider\.(rate-limit|quota|overloaded|unavailable|timeout|transport|model-not-found)$/.test(error.type);
const billingClass = (ref) => ref.startsWith("openai/") ? "chatgpt-subscription" :
  ref.startsWith("opencode-go/") ? "opencode-go" : ref.startsWith("google/") ? "google-free" : "opencode-free";
// A free-model 429/5xx is usually model-specific. Provider-wide cooldowns are
// reserved for authentication/billing failures, or for shared subscription pools.
const providerWide = (provider, status, type) => [401, 402].includes(status) ||
  (provider !== "opencode" && ([429, 502, 504].includes(status) || type === "provider.quota"));
const phases = ["routine", "focused", "explore", "plan", "engineering", "debug", "verify", "subagent", "complex", "critical",
  "visual", "multimodal", "review"];
const reassessmentReasons = ["phase-change", "new-complexity", "architecture", "security", "data-integrity", "different-family", "modality", "verification"];
const implementation = new Set(["routine", "focused", "engineering", "debug", "subagent", "complex", "critical", "multimodal", "visual"]);
const editTools = new Set(["edit", "write", "patch", "apply_patch"]);
const explorationTools = new Set(["read", "grep", "glob", "list", "ls"]);
const shellTools = new Set(["shell", "bash"]);

function hashInput(input) {
  let text;
  try { text = JSON.stringify(input ?? null, Object.keys(input ?? {}).sort()); } catch { text = String(input); }
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function resultTextLength(result) {
  if (!result) return 0;
  if (typeof result.content === "string") return result.content.length;
  if (Array.isArray(result.content)) return result.content.reduce((sum, part) =>
    sum + (typeof part?.text === "string" ? part.text.length : 0), 0);
  return 0;
}

function shellExitCode(result) {
  const code = result?.metadata?.exitCode ?? result?.output?.exitCode;
  return typeof code === "number" ? code : undefined;
}

export default {
  id: "adaptive-model-routing",
  async setup(ctx) {
    const rawGoogle = ctx.options.googleFree ?? {};
    const rawAttestation = rawGoogle.attestationUntil ?? rawGoogle.billingDisabledVerifiedUntil ??
      ctx.options.budget?.googleFree?.attestationUntil ?? 0;
    const attestationUntil = typeof rawAttestation === "number"
      ? (Number.isFinite(rawAttestation) ? rawAttestation : 0) : Date.parse(rawAttestation) || 0;
    const configuredBudget = normalizeBudget({
      ...ctx.options.budget,
      googleFree: {
        ...(ctx.options.budget?.googleFree ?? {}),
        ...rawGoogle,
        attestationUntil,
        expectedCredential: rawGoogle.connection ?? ctx.options.budget?.googleFree?.expectedCredential ?? "",
      },
    });
    let budget = configuredBudget;
    const active = new Map();
    const workingSteps = new Map();
    const executed = new Map();
    const logFile = join(ctx.options.stateDirectory, "routing.jsonl");

    let ledger = emptyLedger();
    let ledgerLoaded = false;
    let ledgerWrite = Promise.resolve();
    let lastLimitsRefresh = 0;

    const loadLedger = async () => {
      if (!ledgerLoaded) {
        ledger = mergeLedger(await ctx.storage.get(ledgerKey));
        ledgerLoaded = true;
      }
      pruneLedger(ledger, Date.now(), budget);
      return ledger;
    };
    const updateLedger = (mutate) => {
      const run = ledgerWrite.then(async () => {
        await loadLedger();
        const result = mutate(ledger);
        await ctx.storage.set(ledgerKey, ledger);
        return result;
      });
      ledgerWrite = run.catch(() => {});
      return run;
    };

    const readProfile = async () => {
      const saved = await ctx.storage.get(profileKey);
      return profiles.has(saved) ? saved : "auto";
    };
    const session = async (id) => unbox(await ctx.session.get({ sessionID: id }));
    const stateFor = (id) => `session/${id}`;
    const save = (id, state) => ctx.storage.set(stateFor(id), state);
    const stored = async (id) => ({ sessionID: id, unsuitable: [], ...await ctx.storage.get(stateFor(id)) });
    const history = async (id) => unbox(await ctx.session.context({ sessionID: id }));
    const selection = (messages) => messages.findLast((message) => message.type === "model-switched")?.id ?? null;
    const selectionChanged = (latest, known) => latest !== null && latest !== known;
    const log = (sessionID, event, fields) => {
      try {
        if (statSync(logFile, { throwIfNoEntry: false })?.size > 1_000_000) renameSync(logFile, `${logFile}.1`);
        appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), sessionID, event, ...fields }) + "\n");
      } catch {
        console.warn("[adaptive-model-routing] Could not write routing audit log");
      }
    };

    async function syncAuthoritativeLimits(sessionID) {
      // Feature-detect the generated client method. OpenCode 2.6.4's Promise
      // plugin context does not expose it, so local accounting is the fallback.
      const read = ctx.experimental?.usage?.limits;
      if (typeof read !== "function" || Date.now() - lastLimitsRefresh < 60_000) return;
      lastLimitsRefresh = Date.now();
      try {
        const result = unbox(await read());
        const data = result?.data ?? result;
        if (data?.go) {
          await updateLedger((current) => {
            applyAuthoritativeLimits(current, data, sessionID, Date.now());
            return current;
          });
        }
      } catch {
        // Authoritative usage is optional; local allowance accounting still applies.
      }
    }

    async function policy() {
      const [profile, openai, google] = await Promise.all([readProfile(),
        ctx.integration.connection.active("openai"), ctx.integration.connection.active("google")]);
      const openaiOAuth = openai?.type === "credential" && openai.method === "oauth" &&
        openai.id === ctx.options.chatGPTCredential;
      const attestationUntil = configuredBudget.googleFree.attestationUntil;
      const activeCredential = google?.type === "credential" && google.method === "key" ? google.id : "";
      const googleFree = {
        enabled: configuredBudget.googleFree.enabled && !!configuredBudget.googleFree.expectedCredential &&
          activeCredential === configuredBudget.googleFree.expectedCredential &&
          Number.isFinite(attestationUntil) && attestationUntil > Date.now(),
        attestationUntil,
        expectedCredential: configuredBudget.googleFree.expectedCredential,
        activeCredential,
      };
      budget = { ...configuredBudget, googleFree: { ...configuredBudget.googleFree, ...googleFree } };
      return { profile, openaiOAuth, freeOnly: profile === "free", googleFree };
    }

    async function implementers(id, info) {
      const root = info.parentID ?? id;
      const children = unbox(await ctx.session.list({ parentID: root, limit: 50 }));
      const records = await Promise.all([root, ...children.map((child) => child.id)].map((child) => ctx.storage.get(`work/${child}`)));
      const underway = [root, ...children.map((child) => child.id)].flatMap((child) => [...executed.get(child) ?? []]);
      return [...new Set([...records.flatMap((record) => record ?? []), ...underway])];
    }

    function modelLimit(ref, inventory) {
      const { providerID, id } = modelRef(ref);
      return inventory.find((entry) => entry.providerID === providerID && entry.id === id)?.limit;
    }

    async function pick(chain, settings, { media = [], estimate = 16000, excluded = [], state, current, critical = false } = {}) {
      await loadLedger();
      const inventory = unbox(await ctx.model.list());
      const implementationFamilies = new Set((settings.implementer ?? []).map(family));
      const isEligible = (ref) => {
        const { providerID, id, variant } = modelRef(ref);
        if (implementationFamilies.has(family(ref))) return false;
        const model = inventory.find((entry) => entry.providerID === providerID && entry.id === id);
        return !!model && permitted(model, settings) && contextFits(model.limit, estimate) &&
          media.every((type) => model.capabilities.input?.includes(type)) &&
          (!variant || model.variants.some((entry) => entry.id === variant));
      };
      const now = Date.now();
      const decision = selectRoute(chain, {
        ledger, budget, now, sessionID: state?.sessionID, taskStartedAt: state?.taskStartedAt,
        current: current ?? state?.applied, promptTokens: estimate, estimatedOutputTokens: 2000,
        isEligible, isPremium, catalogCost: (ref) => {
          const { providerID, id } = modelRef(ref);
          return catalogRate(inventory.find((entry) => entry.providerID === providerID && entry.id === id));
        },
        premiumBlocked: (state?.expensiveSteps ?? 0) >= budget.taskExpensiveSteps,
        critical: critical || state?.task === "critical", excluded,
      });
      return { ...decision, inventory };
    }

    async function apply(id, state, target, reason, current, details = {}) {
      if (current !== target) {
        await ctx.session.switchModel({ sessionID: id, model: modelRef(target) });
        state.selectionID = selection(await history(id));
      }
      state.applied = target;
      if (!state.modelsUsed?.some((ref) => baseRef(ref) === baseRef(target))) {
        state.modelsUsed = [...(state.modelsUsed ?? []), baseRef(target)];
      }
      const { task, verification } = state;
      const choice = details.decision?.choice;
      log(id, "route", {
        task, model: target, billing: billingClass(target), reason, verification,
        reasoning: modelRef(target).variant ?? "default", estimate: state.estimate,
        routeScore: choice ? round(choice.score, 3) : undefined,
        estimatedCostPoints: choice ? round(choice.costPoints, 3) : undefined,
        switchingCostPoints: choice ? round(choice.switchingPoints, 3) : undefined,
        skipped: details.decision?.skipped?.slice(0, 8).map((item) => `${item.model}:${item.reason}`),
        budget: taskMeterSummary(ledger, Date.now(), budget, { sessionID: id, taskStartedAt: state.taskStartedAt }),
        ...(details.cause ? { cause: details.cause } : {}),
      });
    }

    const followup = (state, text) => !state.completed && isContinuation(text);
    const bound = (messages) => {
      const tokens = messages.findLast((message) => message.type === "assistant" && message.tokens)?.tokens;
      return Math.max(16000, (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0) + (tokens?.cache?.write ?? 0) + (tokens?.output ?? 0));
    };
    const modelOf = (info) => info.model ? modelKey(info.model) : base(models.deepHigh);
    const optionsFor = (state, extra) => ({ media: state.media, estimate: state.estimate, state, ...extra });

    // Supported session admission and selection API: https://opencode.ai/docs/build/plugins/server#prompt-admission
    await ctx.session.hook("prompt", async (event) => {
      const id = event.sessionID;
      const [info, previous, messages] = await Promise.all([session(id), stored(id), history(id)]);
      const settings = await policy();
      await loadLedger();
      await syncAuthoritativeLimits(id);
      const current = modelOf(info);
      const parent = info.parentID && await session(info.parentID);
      const role = info.parentID && unbox(await ctx.agent.get({ agentID: info.agent }))?.model;
      const roleModel = role && modelKey(role) === current;
      const inherited = parent?.model && current === modelKey(parent.model) && !roleModel;
      const selectionID = selection(messages);
      const previousRouterVersion = !Object.hasOwn(previous, "selectionID") && current === previous.applied;
      const defaultModel = !previous.applied && !inherited && !roleModel && unbox(await ctx.model.default());
      // ctx.model.default() may return a model entry (`id`) or an editor-style reference (`modelID`).
      const defaultKey = defaultModel && (defaultModel.id ? modelKey(defaultModel) : `${defaultModel.providerID}/${defaultModel.modelID}`);
      const variant = modelRef(current).variant;
      const changed = (selectionChanged(selectionID, previous.selectionID) && !previousRouterVersion) ||
        (previous.applied ? current !== previous.applied :
          roleModel || (variant && variant !== "default" && current !== defaultKey) ||
          base(current) !== (defaultKey ? base(defaultKey) : base(models.deepHigh)));
      const pinned = !inherited && (changed || (previousRouterVersion ? previous.manual && !previous.auto : previous.pinned));
      const manual = settings.profile === "manual" || !!pinned;
      const continuing = followup(previous, event.prompt.text);
      const now = Date.now();
      const media = new Set(continuing ? previous.media ?? [] : []);
      for (const file of event.prompt.files ?? []) {
        const format = file.mediaType ?? file.mime ?? "";
        if (format.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(file.uri ?? "")) media.add("image");
        if (format === "application/pdf" || /\.pdf$/i.test(file.uri ?? "")) media.add("pdf");
        for (const type of ["audio", "video"]) if (format.startsWith(`${type}/`)) media.add(type);
      }
      const text = event.prompt.text ?? "";
      const skills = (event.prompt.skills ?? []).map((skill) => skill.id ?? skill.name);
      const task = classify({ text, skills, agent: info.agent, previous: continuing ? previous.task : undefined, media: media.size > 0 });
      const state = {
        sessionID: id,
        task, pinned: !!pinned, selectionID, applied: current, media: [...media],
        estimate: bound(messages) + Math.ceil(Buffer.byteLength(text) / 4),
        verification: continuing ? previous.verification ?? "pending" : "pending",
        failures: continuing ? previous.failures ?? 0 : 0,
        fallbacks: continuing ? previous.fallbacks ?? [] : [],
        escalations: continuing ? previous.escalations ?? [] : [],
        unsuitable: continuing ? previous.unsuitable ?? [] : [],
        phases: continuing ? previous.phases ?? [] : [],
        completed: false,
        taskStartedAt: continuing ? previous.taskStartedAt ?? now : now,
        expensiveSteps: continuing ? previous.expensiveSteps ?? 0 : 0,
        modelsUsed: continuing ? previous.modelsUsed ?? [] : [],
        loadedSkills: continuing ? previous.loadedSkills ?? [] : [],
        toolCounts: continuing ? previous.toolCounts ?? {} : {},
        stepsSinceCompaction: continuing ? previous.stepsSinceCompaction ?? 0 : 0,
        lastCompactionAt: continuing ? previous.lastCompactionAt ?? 0 : 0,
        previousTask: continuing ? previous.previousTask : undefined,
      };
      if (!manual) {
        const route = task === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
        const initial = continuing && previous.applied && (previous.profile === settings.profile || !settings.freeOnly)
          ? [previous.applied] : [];
        const alternatives = continuing && state.escalations.length
          ? [...escalationChain(task, route, previous.applied), ...candidates(task, route)]
          : candidates(task, route);
        const decision = await pick([...new Set([...initial, ...alternatives])], route,
          optionsFor(state, { excluded: [...state.fallbacks, ...state.unsuitable], current }));
        if (!decision.selected) {
          log(id, "blocked", { task, reason: "no-permitted-model-for-task",
            skipped: decision.skipped.slice(0, 8).map((item) => `${item.model}:${item.reason}`),
            budget: taskMeterSummary(ledger, Date.now(), budget, { sessionID: id, taskStartedAt: state.taskStartedAt }) });
          throw new Error(`Routing: no suitable permitted model for ${task}. Check /routing status and /routing usage.`);
        }
        await apply(id, state, decision.selected, continuing ? "resume-task" : "task-boundary", current, { decision });
      } else {
        const inventory = unbox(await ctx.model.list());
        const selectedModel = inventory.find((model) => base(modelKey(model)) === base(current));
        if (!selectedModel || !permitted(selectedModel, settings)) {
          log(id, "blocked", { task, model: current, reason: "manual-model-not-eligible" });
          throw new Error("Routing: selected model is off for this profile or connection. Select an eligible model or use /routing auto.");
        }
        log(id, "route", { task, model: current, reason: "manual-selection", reasoning: modelRef(current).variant ?? "default", estimate: state.estimate });
      }
      state.profile = settings.profile;
      active.set(id, state);
      await save(id, state);
    });

    // Guard both resolved requests and transport. Never inspect or log credential values or prompts.
    await ctx.session.hook("model.request", async (event) => {
      const settings = await policy();
      const model = unbox(await ctx.model.list()).find((entry) =>
        entry.id === event.model.id && entry.providerID === event.model.providerID);
      if (!model || !permitted(model, { ...settings, freeOnly: settings.freeOnly || event.kind !== "primary",
        googleFree: event.kind === "primary" ? settings.googleFree : undefined })) {
        log(event.sessionID, "blocked", { model: modelKey(event.model), reason: event.kind === "primary" ?
          "unapproved-model-or-connection" : "auxiliary-requires-free-model" });
        throw new Error("Routing: request requires an eligible model and connection; auxiliary inference requires a free model.");
      }
      if (event.kind === "primary" && (settings.profile === "auto" || settings.profile === "free")) {
        const state = active.get(event.sessionID);
        if (state && !state.pinned && base(modelKey(event.model)) === base(state.applied)) {
          await loadLedger();
          const pool = poolOf(modelKey(event.model));
          if (pool !== "free") {
            const guard = poolState(ledger, pool, Date.now(), budget, {
              sessionID: event.sessionID, taskStartedAt: state.taskStartedAt, critical: state.task === "critical",
              ref: modelKey(event.model),
            });
            if (guard.blocked) {
              log(event.sessionID, "blocked", { task: state.task, model: modelKey(event.model),
                reason: `budget-${guard.reason}`, budget: taskMeterSummary(ledger, Date.now(), budget,
                  { sessionID: event.sessionID, taskStartedAt: state.taskStartedAt }) });
              throw new Error(`Routing: ${pool} route is paused (${guard.reason}). Use an eligible fallback or check /routing usage.`);
            }
          }
        }
      }
    });

    await ctx.session.hook("context", (event) => {
      workingSteps.set(event.sessionID, { toolStarted: false });
      const state = active.get(event.sessionID);
      if (!state) return;
      // Include system, transcript, and tool schema overhead without copying attachment bytes.
      // Estimate tokens (~4 bytes/token) rather than comparing raw bytes to token limits.
      let bytes = Buffer.byteLength(JSON.stringify(event.tools));
      const media = new Set(state.media);
      for (const part of [...event.system, ...event.messages.flatMap((message) => message.content ?? [])]) {
        if (typeof part.text === "string") bytes += Buffer.byteLength(part.text);
        if (part.type === "tool-result" || part.type === "tool-call") bytes += Buffer.byteLength(JSON.stringify(part));
        if (["image", "pdf", "audio", "video"].includes(part.type)) media.add(part.type);
      }
      state.media = [...media];
      state.estimate = Math.max(state.estimate, Math.ceil(bytes / 4) + 1024);
    });

    await ctx.tool.hook("execute.before", async ({ sessionID, tool, input }) => {
      const step = workingSteps.get(sessionID);
      if (step) step.toolStarted = true;
      const state = active.get(sessionID);
      if (!state) return;
      if (tool === "skill" && typeof input?.id === "string" && (state.loadedSkills ?? []).includes(input.id)) {
        log(sessionID, "tool-blocked", { task: state.task, tool, reason: "redundant-skill-load", skill: input.id });
        throw new Error(`Routing: skill ${input.id} is already loaded in this task; reuse it instead of loading it again.`);
      }
      if (budget.context.blockRepeatedReads && explorationTools.has(tool)) {
        const key = `${tool}:${hashInput(input)}`;
        const count = state.toolCounts?.[key] ?? 0;
        if (count >= budget.context.maxRepeatedToolCalls) {
          log(sessionID, "tool-blocked", { task: state.task, tool, reason: "repeated-exploration", fingerprint: key.slice(0, 24) });
          throw new Error("Routing: repeated identical exploration is blocked. Use evidence already in context, narrow the query, or edit/act before reading it again.");
        }
        state.toolCounts = { ...(state.toolCounts ?? {}), [key]: count + 1 };
        await save(sessionID, state);
      }
      if (implementation.has(state.task) && !["skill", "routing_checkpoint"].includes(tool)) {
        const used = executed.get(sessionID) ?? new Set();
        used.add(base(state.applied));
        executed.set(sessionID, used);
      }
    });

    await ctx.tool.hook("execute.after", async (event) => {
      const { sessionID, tool, status, input } = event;
      const state = active.get(sessionID);
      if (!state) return;
      if (tool === "skill" && status === "completed" && typeof input?.id === "string") {
        if (!(state.loadedSkills ?? []).includes(input.id)) state.loadedSkills = [...(state.loadedSkills ?? []), input.id];
        await save(sessionID, state);
        const phase = skillPhase(input.id);
        if (!phase || phase === state.task) return;
        // Skills may raise the tier or move to independent review; don't let
        // loading a planning/debugging helper lower the tier of harder work.
        if (["complex", "critical", "review", "visual", "multimodal"].includes(state.task) &&
            !["critical", "review"].includes(phase)) return;
        await verify(sessionID, { outcome: "reassess", phase, reason: "phase-change", justification: "Engineering skill loaded." });
        return;
      }
      if (status === "completed" && budget.context.trimShellOutput && shellTools.has(tool)) {
        const trimmed = trimToolResult(event.result, budget.context.maxToolOutputChars);
        if (trimmed.truncated) {
          // Supported tool result replacement (execute.after can replace the model-visible result).
          event.result = trimmed.result;
          state.estimate = state.estimate + Math.ceil(trimmed.omitted / 4);
          log(sessionID, "context-trimmed", { task: state.task, tool, reason: "large-shell-output",
            omittedChars: trimmed.omitted, maxChars: budget.context.maxToolOutputChars });
        }
      }
      const exitCode = shellExitCode(event.result);
      if (status === "completed" && editTools.has(tool)) {
        state.toolCounts = {};
        state.lastEditAt = Date.now();
        if (state.task === "verify" && state.previousTask) {
          const phase = state.previousTask;
          state.previousTask = undefined;
          await verify(sessionID, { outcome: "reassess", phase, reason: "phase-change", justification: "Implementation resumed after verification." });
          return;
        }
      }
      const command = typeof input?.command === "string" ? input.command : undefined;
      if (command && isVerificationCommand(command)) {
        const failed = status !== "completed" || (exitCode !== undefined && exitCode !== 0);
        const settings = await policy();
        if (!state.pinned && settings.profile !== "manual") {
          if (failed && !["debug", "critical", "review"].includes(state.task)) {
            state.previousTask = state.task;
            log(sessionID, "auto-reassess", { task: state.task, reason: "verification-failed", tool });
            await verify(sessionID, { outcome: "reassess", phase: "debug", reason: "verification", justification: "Verification command failed." });
            return;
          }
          if (!failed && ["routine", "focused", "engineering", "debug", "complex"].includes(state.task)) {
            const previous = state.task;
            state.previousTask = previous === "debug" ? "debug" : previous;
            log(sessionID, "auto-reassess", { task: state.task, reason: "verification-passed", tool });
            await verify(sessionID, { outcome: "reassess", phase: "verify", reason: "verification", justification: "Verification command passed." });
            return;
          }
        }
      }
      // Adaptive compaction: only after tool work, never inside a model request hook.
      if (budget.context.autoCompact && typeof ctx.session.compact === "function") {
        const now = Date.now();
        const inventory = unbox(await ctx.model.list());
        state.stepsSinceCompaction = state.stepsSinceCompaction ?? 0;
        const outputChars = resultTextLength(event.result);
        const estimate = state.estimate + Math.ceil(outputChars / 4);
        if (shouldCompact(estimate, modelLimit(state.applied, inventory), budget, state.lastCompactionAt,
            state.stepsSinceCompaction, now)) {
          state.lastCompactionAt = now;
          state.stepsSinceCompaction = 0;
          state.toolCounts = {};
          await save(sessionID, state);
          log(sessionID, "compaction-request", { task: state.task, model: state.applied, reason: "context-economics",
            estimate, threshold: Math.min(budget.context.compactAfterTokens,
              Math.floor((modelLimit(state.applied, inventory)?.input ?? modelLimit(state.applied, inventory)?.context ?? Infinity) * budget.context.compactShare)) });
          try { await ctx.session.compact({ sessionID }); } catch {
            log(sessionID, "compaction-request-failed", { task: state.task, model: state.applied });
          }
        }
      }
    });

    async function transportGuard(model, address, method, headers) {
      let chatGPTMethod;
      if (model.providerID === "openai") {
        const connection = await ctx.integration.connection.active("openai");
        if (connection?.type === "credential" && connection.method === "oauth" &&
            connection.id === ctx.options.chatGPTCredential) {
          // Compare the request's actual Authorization header, not just the catalog's account label.
          const credential = await ctx.integration.connection.resolve(connection);
          chatGPTMethod = verifiedChatGPTMethod(connection, ctx.options.chatGPTCredential, credential, headers);
        }
      }
      return permittedEndpoint(model.providerID, address, method, chatGPTMethod);
    }
    async function checkTransport(sessionID, model, address, method, headers) {
      if (await transportGuard(model, address, method, headers)) return;
      log(sessionID, "blocked", { model: modelKey(model), reason: "unapproved-inference-endpoint" });
      throw new Error("Routing: blocked an unapproved inference endpoint.");
    }
    await ctx.session.hook("http.request", ({ sessionID, model, request }) =>
      checkTransport(sessionID, model, request.url, request.method, request.headers));
    await ctx.session.hook("experimental.ws.handshake", ({ sessionID, model, url, headers }) =>
      checkTransport(sessionID, model, url, "WS", new Headers(headers)));
    // Serving a fixed title costs nothing, even if no free title model can currently resolve.
    await ctx.session.hook("title", (event) => { event.result = "Coding session"; });

    const responseUsage = (sessionID, model, fields, at) => {
      void updateLedger((current) => {
        if (fields.allowance !== undefined || fields.billingSource === "balance") {
          recordAllowance(current, {
            at, sessionID, model, allowance: fields.allowance ?? 0, billingSource: fields.billingSource,
            tokens: fields.tokens, listCost: fields.listCost, cost: fields.cost,
          });
        }
        return current;
      }).then(() => {
        log(sessionID, "response-usage", {
          model: baseRef(model), allowance: fields.allowance, billingSource: fields.billingSource,
          listCost: fields.listCost, cost: fields.cost, tokens: fields.tokens?.input !== undefined ? {
            input: fields.tokens.input, output: fields.tokens.output, cacheRead: fields.tokens.cache.read,
            cacheWrite: fields.tokens.cache.write, reasoning: fields.tokens.reasoning,
          } : undefined,
        });
        if (fields.billingSource === "balance") {
          log(sessionID, "budget-alert", { model: baseRef(model), reason: "balance-overage-observed" });
          console.warn("[adaptive-model-routing] Provider billed balance overage; paid routes are paused.");
        }
      }).catch(() => {});
    };

    await ctx.session.hook("http.response", (event) => {
      const { providerID } = event.model;
      const { status, headers } = event.response;
      const now = Date.now();
      const model = modelKey(event.model);
      if (status < 400 && providerID === "openai") {
        const windows = parseCodexHeaders(headers, now);
        if (Object.keys(windows).length > 0) {
          void updateLedger((current) => {
            for (const [window, meter] of Object.entries(windows)) {
              recordMeter(current, { at: now, sessionID: event.sessionID, pool: "chatgpt", window,
                percent: meter.percent, limited: meter.limited, resetsAt: meter.resetsAt, source: meter.source });
            }
            return current;
          }).catch(() => {});
        }
      }
      if (status < 400 && providerID === "opencode-go") {
        try {
          const clone = event.response.clone();
          void clone.text().then((text) => {
            const fields = extractUsageFromBody(text);
            if (fields) responseUsage(event.sessionID, model, fields, Date.now());
          }).catch(() => {});
        } catch {
          // A transport with an uncloneable body falls back to step-level token accounting.
        }
      }
      if (event.response.ok) return;
      if (!unavailable({ status, type: "" })) return;
      const key = providerWide(providerID, status) ? providerID : base(model);
      const retry = retryAfter(headers.get("retry-after"), now);
      const until = Math.max(retry || 0, now + budget.cooldownMs);
      void updateLedger((current) => {
        recordCooldown(current, key, until, `http-${status}`);
        return current;
      }).catch(() => {});
    });

    await ctx.session.hook("retry", async (event) => {
      if (!unavailable(event.error)) return;
      const id = event.sessionID;
      const failed = base(modelKey(event.model));
      const wide = providerWide(event.model.providerID, event.error.status, event.error.type);
      const key = wide ? event.model.providerID : failed;
      const now = Date.now();
      const until = await updateLedger((current) => {
        if (!cooldownInfo(current, key, now)) recordCooldown(current, key, now + budget.cooldownMs, `retry-${event.error.status ?? event.error.type}`);
        recordCooldown(current, failed, now + budget.cooldownMs, `retry-${event.error.status ?? event.error.type}`);
        return current.cooldowns[key]?.until ?? now + budget.cooldownMs;
      });
      log(id, "provider-failure", { model: modelKey(event.model), status: event.error.status, attempt: event.attempt,
        type: event.error.type, cooldownKey: key, cooldownUntil: new Date(until).toISOString() });
      const state = active.get(id);
      const settings = await policy();
      if (!state || state.pinned || settings.profile === "manual") {
        if (event.attempt > 2) event.decision = { retry: false };
        return;
      }
      if (workingSteps.get(id)?.toolStarted || state.fallbacks.length >= 3 || base(state.applied) !== failed) {
        event.decision = { retry: false };
        return;
      }
      const info = await session(id);
      const route = state.task === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
      const chain = [...(state.escalations.length ? escalationChain(state.task, route, state.applied) : []),
        ...candidates(state.task, route)];
      const excluded = [failed, ...state.fallbacks, ...state.escalations, ...state.unsuitable];
      const ordered = fallbackOrder([...new Set(chain)], failed, event.error.status, { freeOnly: settings.freeOnly });
      const decision = await pick(ordered, route, optionsFor(state, { excluded, current: state.applied }));
      const target = decision.selected;
      if (!target || active.get(id) !== state) {
        event.decision = { retry: false };
        log(id, "blocked", { task: state.task, reason: "provider-fallback-exhausted",
          skipped: decision.skipped.slice(0, 8).map((item) => `${item.model}:${item.reason}`),
          budget: taskMeterSummary(ledger, Date.now(), budget, { sessionID: id, taskStartedAt: state.taskStartedAt }) });
        return;
      }
      if (modelOf(await session(id)) !== state.applied ||
          selectionChanged(selection(await history(id)), state.selectionID) || active.get(id) !== state) return;
      state.fallbacks.push(failed);
      await apply(id, state, target, "provider-fallback", state.applied, { decision, cause: `provider-${event.error.status ?? event.error.type}` });
      await save(id, state);
      // Native retry continues from the current step; never replay user prompts or tool calls.
      event.decision = { retry: true, delay: 0 };
    });

    // Automatic task-boundary guard. Runs before each model step and can change the
    // model/reasoning for the next step without waiting for a new user prompt.
    await ctx.session.hook("experimental.step", async (event) => {
      const id = event.sessionID;
      const state = active.get(id);
      if (!state || state.pinned || state.completed) return;
      const settings = await policy();
      if (settings.profile === "manual") return;
      if (workingSteps.get(id)?.toolStarted) return;
      const info = await session(id);
      if (modelOf(info) !== state.applied ||
          selectionChanged(selection(await history(id)), state.selectionID)) return;
      await loadLedger();
      const critical = state.task === "critical";
      const premiumBlocked = (state.expensiveSteps ?? 0) >= budget.taskExpensiveSteps;
      const route = state.task === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
      const chain = [state.applied, ...(state.escalations.length ? escalationChain(state.task, route, state.applied) : []),
        ...candidates(state.task, route)];
      const decision = await pick([...new Set(chain)], route, optionsFor(state, {
        excluded: [...state.fallbacks, ...state.unsuitable], current: state.applied, critical,
      }));
      if (!decision.selected || decision.selected === state.applied) return;
      const currentBase = base(state.applied);
      const skipReason = decision.skipped.find((item) => item.model === currentBase)?.reason;
      const reason = premiumBlocked && isPremium(state.applied) ? "expensive-step-cap" : "auto-budget-guard";
      log(id, "auto-reroute", { task: state.task, from: state.applied, to: decision.selected,
        reason, skipReason, expensiveSteps: state.expensiveSteps ?? 0 });
      await apply(id, state, decision.selected, reason, state.applied, { decision, cause: skipReason });
      await save(id, state);
    });

    async function verify(id, { outcome, phase, reason, justification }) {
      const state = active.get(id) ?? await stored(id);
      if (!state.applied) return "No active routing decision.";
      const info = await session(id);
      const settings = await policy();
      await loadLedger();
      if (outcome === "handoff") {
        if (typeof justification !== "string" || !justification.trim() || justification.length > 240) {
          return "Supply a concise handoff reason (1–240 characters).";
        }
        if (phase && !phases.includes(phase)) return "Supply a valid phase for the handoff.";
        log(id, "handoff", { task: state.task, model: state.applied, phase: phase ?? state.task, reason });
        state.lastCompactionAt = Date.now();
        state.stepsSinceCompaction = 0;
        state.toolCounts = {};
        state.estimate = Math.max(16000, Math.round((state.estimate ?? 16000) * 0.15));
        let rerouted = false;
        if (phase && phase !== state.task) {
          state.previousTask = state.task;
          state.task = phase;
          state.failures = 0;
          state.verification = "pending";
          if (!state.pinned && settings.profile !== "manual") {
            const route = phase === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
            const decision = await pick(candidates(phase, route), route, optionsFor(state, { current: modelOf(info) }));
            if (decision.selected) {
              await apply(id, state, decision.selected, "handoff-phase", modelOf(info), { decision });
              rerouted = true;
            }
          }
        }
        await save(id, state);
        if (typeof ctx.session.compact === "function") {
          try { await ctx.session.compact({ sessionID: id }); } catch {
            return "Handoff recorded, but compaction could not be requested; finish the current step concisely.";
          }
        }
        return rerouted ? `Scoped handoff requested for ${phase}; next model step uses ${state.applied} after compaction.` :
          "Scoped handoff requested; OpenCode compaction will preserve requirements, decisions, file scope, and next steps.";
      }
      const reassess = outcome === "reassess";
      if (reassess && (!phases.includes(phase) || !reassessmentReasons.includes(reason) ||
          typeof justification !== "string" || !justification.trim() || justification.length > 240)) {
        return "Supply a phase, a reason category, and a concise justification (1–240 characters).";
      }
      if (reassess && phase !== "review" && ["architecture", "security", "data-integrity"].includes(reason)) phase = "critical";
      if (!reassess) state.verification = outcome;
      // Justifications can quote source code or tool output; persist only the fixed category.
      log(id, "verification", { task: state.task, model: state.applied, outcome, phase, reason });
      if (outcome === "failed") state.failures++;
      if (outcome === "passed") {
        state.failures = 0;
        if (!state.completed) {
          const models = [...new Set([...(state.modelsUsed ?? []), base(state.applied)])];
          await updateLedger((current) => {
            recordOutcome(current, { at: Date.now(), models, passed: true });
            return current;
          });
        }
        state.completed = true;
      }
      await save(id, state);
      if ((outcome === "failed" && state.failures < 2) || outcome === "passed") {
        return outcome === "failed" ? "Make one targeted retry if justified; rerun the check." : "Verification recorded.";
      }
      const task = reassess ? phase : state.task;
      if (settings.profile === "manual" || state.pinned) return "Checkpoint recorded; manual selection retained.";
      if (state.completed) return "This task is already verified; begin the next task at a new boundary.";
      if (state.phases.length + state.escalations.length >= 5 || (!reassess && state.escalations.length >= 3)) {
        return "Routing switch budget exhausted; report the blocker.";
      }
      const route = task === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
      let chain = escalationChain(task, route, state.applied);
      const changePhase = reassess && phase !== state.task;
      if (changePhase) {
        // Automatic verification evidence may revisit verify/debug/routine as work progresses,
        // but still consumes the same bounded switch budget as explicit phase changes.
        if (state.phases.includes(phase) && phase !== "critical" && reason !== "verification") {
          return "This phase was already routed in this task; continue or report the blocker.";
        }
        if (state.task === "critical" && state.verification !== "pending" && state.verification !== "passed") {
          return "Resolve the critical verification finding before lowering the capability tier.";
        }
        chain = candidates(task, route);
      }
      const decision = await pick(chain, route, optionsFor(state, {
        excluded: [...state.fallbacks, ...(changePhase ? [] : [state.applied, ...state.escalations, ...state.unsuitable])],
        current: state.applied, critical: task === "critical",
      }));
      const target = decision.selected;
      if (!target) return "No further eligible model meets the capability, context, budget, and cost constraints. Report the blocker.";
      const current = modelOf(await session(id));
      if (current !== state.applied || selectionChanged(selection(await history(id)), state.selectionID)) return "Model selection changed; routing preserved it.";
      if (changePhase) {
        state.phases.push(phase);
        state.unsuitable = [];
        if (phase === "verify" || phase === "routine" || phase === "explore") state.expensiveSteps = 0;
      } else {
        state.escalations.push(target);
        if (!reassess) state.unsuitable.push(current);
      }
      const switched = current !== target;
      state.task = task;
      state.failures = 0;
      state.verification = "pending";
      await apply(id, state, target, reassess ? `reassess-${reason}` : `verification-${outcome}`, current, { decision });
      await save(id, state);
      return switched ? `Next model step uses ${target}. Continue from the evidence already in context.` :
        `Phase ${task} recorded; the current model is still suitable.`;
    }

    await ctx.tool.transform((editor) => editor.add({
      name: "routing_checkpoint",
      description: "Record task-boundary evidence or request routing reassessment. For reassess, choose a phase, reason category and concise justification; for failed, make at most one targeted fix before reporting another failure. Use passed only when the task is verified. Use handoff to request a native scoped checkpoint before the next phase.",
      options: { codemode: false },
      input: { type: "object", properties: {
        outcome: { enum: ["passed", "failed", "blocked", "review-unresolved", "reassess", "handoff"] },
        phase: { enum: phases }, reason: { enum: reassessmentReasons },
        justification: { type: "string", maxLength: 240 },
      },
        required: ["outcome"], additionalProperties: false },
      execute: async (input, { sessionID }) => ({ content: await verify(sessionID, input) }),
    }));

    await ctx.command.transform((editor) => editor.add({
      name: "routing",
      description: "Routing status, eligible models, profiles, and session pins",
      execute: async ({ sessionID, prompt }) => {
        const option = prompt.text.trim().toLowerCase() || "status";
        const info = await session(sessionID);
        const state = await stored(sessionID);
        await loadLedger();
        if (profiles.has(option)) await ctx.storage.set(profileKey, option);
        if (["auto", "free", "pin"].includes(option)) {
          const updated = { ...state, pinned: option === "pin", applied: modelOf(info), selectionID: selection(await history(sessionID)) };
          if (option !== "pin") updated.completed = true;
          await save(sessionID, updated);
          if (active.has(sessionID)) Object.assign(active.get(sessionID), updated);
        }
        const settings = await policy();
        const usageText = "Usage: /routing status|models|usage|auto|free|manual|pin";
        const status = await stored(sessionID);
        const eligible = unbox(await ctx.model.list()).filter((model) => permitted(model, settings)).map(modelKey);
        const meters = taskMeterSummary(ledger, Date.now(), budget, { sessionID, taskStartedAt: status.taskStartedAt });
        const googleStatus = budget.googleFree.enabled ? "enabled" : "disabled";
        const meterLine = `Usage: Go ${meters.go.percent}% (${meters.go.source}), ChatGPT ${meters.chatgpt.percent === null ? "unknown" : `${meters.chatgpt.percent}%`} (${meters.chatgpt.source}); Google Free: ${googleStatus} (${meters.google.reason}${budget.googleFree.enabled && meters.google.limit > 0 ? `, ${meters.google.remaining}/${meters.google.limit} left` : ""}); task Go ${meters.go.taskPercent}%.`;
        const verdict = option === "models" ? `Eligible in ${settings.profile}: ${eligible.join(", ") || "none"}.` :
          option === "usage" ? formatUsage(ledger, Date.now(), budget) :
          profiles.has(option) || ["status", "pin"].includes(option)
            ? `Routing: ${settings.profile}; selection: ${modelOf(info)}${status.pinned ? " (pinned)" : ""}${eligible.includes(base(modelOf(info))) ? "" : " (off or unavailable)"}; ChatGPT sign-in: ${settings.openaiOAuth ? "pinned" : "not pinned"}.\n${meterLine}`
            : usageText;
        await ctx.session.synthetic({ sessionID, text: verdict, description: verdict, metadata: { routingStatus: true }, resume: false });
      },
    }));

    const events = new AbortController();
    const steps = new Map();
    void (async () => {
      for await (const event of ctx.event.subscribe({
        signal: events.signal,
        types: ["session.step.started", "session.step.ended", "session.step.failed", "session.idle",
          "session.compaction.ended", "session.compaction.failed"],
      })) {
        const id = event.data.sessionID;
        const state = active.get(id);
        if (!state) continue;
        if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
          state.stepsSinceCompaction = 0;
          state.lastCompactionAt = Date.now();
          state.toolCounts = {};
          state.estimate = event.type === "session.compaction.ended"
            ? Math.max(16000, Math.round((state.estimate ?? 16000) * 0.15)) : state.estimate;
          log(id, "compaction", { task: state.task, outcome: event.type.endsWith("ended") ? "completed" : "failed",
            reason: event.data.reason, model: event.data.model ? modelKey(event.data.model) : undefined,
            tokens: event.data.tokens, cost: event.data.cost });
          await save(id, state);
          continue;
        }
        if (event.type === "session.step.started") {
          const model = modelKey(event.data.model);
          steps.set(event.data.assistantMessageID, { model, task: state.task, sessionID: id, reasoning: modelRef(model).variant ?? "default" });
          state.stepsSinceCompaction = (state.stepsSinceCompaction ?? 0) + 1;
          if (isPremium(model)) state.expensiveSteps = (state.expensiveSteps ?? 0) + 1;
          await save(id, state);
          continue;
        }
        if (event.type === "session.step.ended" || event.type === "session.step.failed") {
          const step = steps.get(event.data.assistantMessageID);
          steps.delete(event.data.assistantMessageID);
          if (!step) continue;
          const tokens = event.data.tokens ?? {};
          const cacheRead = Number(tokens.cache?.read) || 0;
          const promptTokens = (Number(tokens.input) || 0) + cacheRead + (Number(tokens.cache?.write) || 0);
          const cacheRatio = promptTokens > 0 ? round(cacheRead / promptTokens, 3) : 0;
          const outcome = event.type === "session.step.ended" ? (event.data.finish ?? "ended") : "failed";
          log(id, "execution", { ...step, billing: billingClass(step.model), outcome,
            tokens: event.data.tokens, cost: event.data.cost, cacheReadRatio: cacheRatio });
          await updateLedger((current) => {
            recordStep(current, { at: Date.now(), sessionID: id, model: step.model, pool: poolOf(step.model),
              task: step.task, tokens: event.data.tokens, cost: event.data.cost, outcome });
            return current;
          }).catch(() => {});
          if (event.type === "session.step.ended" && implementation.has(step.task) &&
              (event.data.finish !== "tool-calls" || executed.get(id)?.has(base(step.model)))) {
            const ref = base(step.model);
            if (executed.has(id)) executed.get(id).add(ref);
            const recorded = (await ctx.storage.get(`work/${id}`)) ?? [];
            if (!recorded.includes(ref)) await ctx.storage.set(`work/${id}`, [...recorded, ref]);
          }
          continue;
        }
        active.delete(id);
        workingSteps.delete(id);
        executed.delete(id);
        for (const [key, step] of steps) if (step.sessionID === id) steps.delete(key);
        try {
          const info = await session(id);
          if (info.outcome === "failed" && state.verification !== "passed" && !state.outcomeRecorded) {
            state.outcomeRecorded = true;
            await updateLedger((current) => {
              recordOutcome(current, { at: Date.now(), models: state.modelsUsed ?? [], passed: false });
              return current;
            }).catch(() => {});
            await save(id, state).catch(() => {});
          }
          log(id, "session-idle", { outcome: info.outcome, verification: state.verification,
            sessionTotals: info.tokens, sessionCost: info.cost,
            budget: taskMeterSummary(ledger, Date.now(), budget, { sessionID: id, taskStartedAt: state.taskStartedAt }) });
        } catch {
          // A removed or moved session has no local totals.
        }
      }
    })().catch(() => {
      if (!events.signal.aborted) console.warn("[adaptive-model-routing] Audit event subscription ended");
    });
    return () => events.abort();
  },
};
