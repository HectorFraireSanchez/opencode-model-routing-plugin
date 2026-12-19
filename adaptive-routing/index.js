import { appendFileSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import { base, candidates, classify, contextFits, escalationChain, family, isContinuation, modelKey,
  modelRef, models, permitted, permittedEndpoint, retryAfter, skillPhase, verifiedChatGPTMethod } from "./policy.mjs";

const profiles = new Set(["auto", "free", "manual"]);
const profileKey = "routing-profile-v2";
const unbox = (value) => value?.data ?? value;
const unavailable = (error) =>
  [401, 402, 403, 404, 408, 429, 500, 502, 503, 504].includes(error.status) ||
  /^provider\.(rate-limit|quota|overloaded|unavailable|timeout|transport|model-not-found)$/.test(error.type);
const billingClass = (ref) => ref.startsWith("openai/") ? "chatgpt-subscription" :
  ref.startsWith("opencode-go/") ? "opencode-go" : "opencode-free";
const providerWide = (provider, status, type) => [401, 402, 502, 504].includes(status) ||
  (provider !== "opencode" && (status === 429 || type === "provider.quota"));
const phases = ["routine", "focused", "explore", "plan", "engineering", "debug", "verify", "subagent", "complex", "critical",
  "visual", "multimodal", "review"];
const reassessmentReasons = ["phase-change", "new-complexity", "architecture", "security", "data-integrity", "different-family", "modality", "verification"];
const implementation = new Set(["routine", "focused", "engineering", "debug", "subagent", "complex", "critical", "multimodal", "visual"]);

export default {
  id: "adaptive-model-routing",
  async setup(ctx) {
    const active = new Map();
    const workingSteps = new Map();
    const executed = new Map();
    const cooldowns = new Map();
    const logFile = join(ctx.options.stateDirectory, "routing.jsonl");
    const readProfile = async () => {
      const saved = await ctx.storage.get(profileKey);
      return profiles.has(saved) ? saved : "auto";
    };
    const session = async (id) => unbox(await ctx.session.get({ sessionID: id }));
    const stateFor = (id) => `session/${id}`;
    const save = (id, state) => ctx.storage.set(stateFor(id), state);
    const stored = async (id) => ({ unsuitable: [], ...await ctx.storage.get(stateFor(id)) });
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

    async function policy() {
      const [profile, openai] = await Promise.all([readProfile(), ctx.integration.connection.active("openai")]);
      const openaiOAuth = openai?.type === "credential" && openai.method === "oauth" &&
        openai.id === ctx.options.chatGPTCredential;
      return { profile, openaiOAuth, freeOnly: profile === "free" };
    }

    async function implementers(id, info) {
      const root = info.parentID ?? id;
      const children = unbox(await ctx.session.list({ parentID: root, limit: 50 }));
      const records = await Promise.all([root, ...children.map((child) => child.id)].map((child) => ctx.storage.get(`work/${child}`)));
      const underway = [root, ...children.map((child) => child.id)].flatMap((child) => [...executed.get(child) ?? []]);
      return [...new Set([...records.flatMap((record) => record ?? []), ...underway])];
    }

    async function pick(chain, settings, { media = [], estimate = 16000, excluded = [] } = {}) {
      const inventory = unbox(await ctx.model.list());
      const implementationFamilies = new Set((settings.implementer ?? []).map(family));
      return chain.find((ref) => {
        const { providerID, id, variant } = modelRef(ref);
        if (excluded.includes(base(ref)) || excluded.includes(ref) || implementationFamilies.has(family(ref)) ||
            (cooldowns.get(base(ref)) ?? 0) > Date.now() || (cooldowns.get(providerID) ?? 0) > Date.now()) return false;
        const model = inventory.find((entry) => entry.providerID === providerID && entry.id === id);
        return model && permitted(model, settings) && contextFits(model.limit, estimate) &&
          media.every((type) => model.capabilities.input?.includes(type)) &&
          (!variant || model.variants.some((entry) => entry.id === variant));
      });
    }

    async function apply(id, state, target, reason, current) {
      if (current !== target) {
        await ctx.session.switchModel({ sessionID: id, model: modelRef(target) });
        state.selectionID = selection(await history(id));
      }
      state.applied = target;
      const { task, verification } = state;
      log(id, "route", { task, model: target, billing: billingClass(target), reason, verification });
    }

    const followup = (state, text) => !state.completed && isContinuation(text);
    const bound = (messages) => {
      const tokens = messages.findLast((message) => message.type === "assistant" && message.tokens)?.tokens;
      return Math.max(16000, (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0) + (tokens?.output ?? 0));
    };
    const modelOf = (info) => info.model ? modelKey(info.model) : base(models.deepHigh);
    const optionsFor = (state, extra) => ({ media: state.media, estimate: state.estimate, ...extra });

    // Supported session admission and selection API: https://opencode.ai/docs/build/plugins/server#prompt-admission
    await ctx.session.hook("prompt", async (event) => {
      const id = event.sessionID;
      const [info, previous, messages] = await Promise.all([session(id), stored(id), history(id)]);
      const settings = await policy();
      const current = modelOf(info);
      const parent = info.parentID && await session(info.parentID);
      const role = info.parentID && unbox(await ctx.agent.get({ agentID: info.agent }))?.model;
      const roleModel = role && modelKey(role) === current;
      const inherited = parent?.model && current === modelKey(parent.model) && !roleModel;
      const selectionID = selection(messages);
      const previousRouterVersion = !Object.hasOwn(previous, "selectionID") && current === previous.applied;
      const defaultModel = !previous.applied && !inherited && !roleModel && unbox(await ctx.model.default());
      // ctx.model.default() may return a model entry (`id`) or an editor-style reference (`modelID`).
      const defaultKey = defaultModel && (defaultModel.id ? modelKey(defaultModel) :
        `${defaultModel.providerID}/${defaultModel.modelID}`);
      const variant = modelRef(current).variant;
      const changed = (selectionChanged(selectionID, previous.selectionID) && !previousRouterVersion) ||
        (previous.applied ? current !== previous.applied :
          roleModel || (variant && variant !== "default" && current !== defaultKey) ||
          base(current) !== (defaultKey ? base(defaultKey) : base(models.deepHigh)));
      const pinned = !inherited && (changed || (previousRouterVersion ? previous.manual && !previous.auto : previous.pinned));
      const manual = settings.profile === "manual" || !!pinned;
      const media = new Set(followup(previous, event.prompt.text) ? previous.media ?? [] : []);
      for (const file of event.prompt.files ?? []) {
        const format = file.mediaType ?? file.mime ?? "";
        if (format.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(file.uri ?? "")) media.add("image");
        if (format === "application/pdf" || /\.pdf$/i.test(file.uri ?? "")) media.add("pdf");
        for (const type of ["audio", "video"]) if (format.startsWith(`${type}/`)) media.add(type);
      }
      const text = event.prompt.text ?? "";
      const skills = (event.prompt.skills ?? []).map((skill) => skill.id ?? skill.name);
      const continuing = followup(previous, event.prompt.text);
      const task = classify({ text, skills, agent: info.agent, previous: continuing ? previous.task : undefined, media: media.size > 0 });
      const state = {
        task, pinned: !!pinned, selectionID, applied: current, media: [...media],
        estimate: bound(messages) + Buffer.byteLength(text),
        verification: continuing ? previous.verification ?? "pending" : "pending",
        failures: continuing ? previous.failures ?? 0 : 0,
        fallbacks: continuing ? previous.fallbacks ?? [] : [],
        escalations: continuing ? previous.escalations ?? [] : [],
        unsuitable: continuing ? previous.unsuitable ?? [] : [],
        phases: continuing ? previous.phases ?? [] : [],
        completed: false,
      };
      if (!manual) {
        const route = task === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
        const initial = continuing && previous.applied && (previous.profile === settings.profile || !settings.freeOnly)
          ? [previous.applied] : [];
        const alternatives = continuing && state.escalations.length
          ? [...escalationChain(task, route, previous.applied), ...candidates(task, route)]
          : candidates(task, route);
        const target = await pick([...new Set([...initial, ...alternatives])], route,
          optionsFor(state, { excluded: [...state.fallbacks, ...state.unsuitable] }));
        if (!target) {
          log(id, "blocked", { task, reason: "no-permitted-model-for-task" });
          throw new Error(`Routing: no suitable permitted model for ${task}. Check /routing status.`);
        }
        await apply(id, state, target, continuing ? "resume-task" : "task-boundary", current);
      } else {
        const selectedModel = (unbox(await ctx.model.list())).find((model) => base(modelKey(model)) === base(current));
        if (!selectedModel || !permitted(selectedModel, settings)) {
          log(id, "blocked", { task, model: current, reason: "manual-model-not-eligible" });
          throw new Error("Routing: selected model is off for this profile or connection. Select an eligible model or use /routing auto.");
        }
        log(id, "route", { task, model: current, reason: "manual-selection" });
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
      if (!model || !permitted(model, { ...settings, freeOnly: settings.freeOnly || event.kind !== "primary" })) {
        log(event.sessionID, "blocked", { model: modelKey(event.model), reason: event.kind === "primary" ?
          "unapproved-model-or-connection" : "auxiliary-requires-free-model" });
        throw new Error("Routing: request requires an eligible model and connection; auxiliary inference requires a free model.");
      }
    });

    await ctx.session.hook("context", (event) => {
      workingSteps.set(event.sessionID, { toolStarted: false });
      const state = active.get(event.sessionID);
      if (!state) return;
      // Include system, transcript, and tool schema overhead without copying attachment bytes.
      let bytes = Buffer.byteLength(JSON.stringify(event.tools));
      const media = new Set(state.media);
      for (const part of [...event.system, ...event.messages.flatMap((message) => message.content ?? [])]) {
        if (typeof part.text === "string") bytes += Buffer.byteLength(part.text);
        if (part.type === "tool-result" || part.type === "tool-call") bytes += Buffer.byteLength(JSON.stringify(part));
        if (["image", "pdf", "audio", "video"].includes(part.type)) media.add(part.type);
      }
      state.media = [...media];
      state.estimate = Math.max(state.estimate, bytes + 4096);
    });
    await ctx.tool.hook("execute.before", ({ sessionID, tool }) => {
      const step = workingSteps.get(sessionID);
      if (step) step.toolStarted = true;
      const state = active.get(sessionID);
      if (state && implementation.has(state.task) && !["skill", "routing_checkpoint"].includes(tool)) {
        const models = executed.get(sessionID) ?? new Set();
        models.add(base(state.applied));
        executed.set(sessionID, models);
      }
    });
    await ctx.tool.hook("execute.after", async ({ sessionID, tool, status, input }) => {
      if (tool !== "skill" || status !== "completed" || typeof input?.id !== "string") return;
      const state = active.get(sessionID);
      const phase = skillPhase(input.id);
      if (!state || !phase || phase === state.task) return;
      // Skills may raise the tier or move to independent review; don't let
      // loading a planning/debugging helper lower the tier of harder work.
      if (["complex", "critical", "review", "visual", "multimodal"].includes(state.task) &&
          !["critical", "review"].includes(phase)) return;
      await verify(sessionID, { outcome: "reassess", phase, reason: "phase-change", justification: "Engineering skill loaded." });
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

    await ctx.session.hook("http.response", (event) => {
      if (event.response.ok) return;
      const { providerID } = event.model;
      const { status, headers } = event.response;
      if (!unavailable({ status, type: "" })) return;
      const key = providerWide(providerID, status) ? providerID : base(modelKey(event.model));
      cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, retryAfter(headers.get("retry-after")), Date.now() + 60_000));
    });

    await ctx.session.hook("retry", async (event) => {
      if (!unavailable(event.error)) return;
      const id = event.sessionID;
      const failed = base(modelKey(event.model));
      const key = providerWide(event.model.providerID, event.error.status, event.error.type) ? event.model.providerID : failed;
      if ((cooldowns.get(key) ?? 0) < Date.now()) cooldowns.set(key, Date.now() + 60_000);
      log(id, "provider-failure", { model: modelKey(event.model), status: event.error.status, attempt: event.attempt });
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
      // A rate-limited model may share a quota with its neighbors; try an
      // eligible independent provider first, then other models in its pool.
      const otherProviders = chain.filter((ref) => modelRef(ref).providerID !== event.model.providerID);
      const ordered = event.error.status === 429 ? [...otherProviders, ...chain] : chain;
      const target = await pick(ordered, route, optionsFor(state, { excluded }));
      if (!target || active.get(id) !== state) {
        event.decision = { retry: false };
        log(id, "blocked", { task: state.task, reason: "provider-fallback-exhausted" });
        return;
      }
      if (modelOf(await session(id)) !== state.applied ||
          selectionChanged(selection(await history(id)), state.selectionID) || active.get(id) !== state) return;
      state.fallbacks.push(failed);
      await apply(id, state, target, "provider-fallback", state.applied);
      await save(id, state);
      // Native retry continues from the current step; never replay user prompts or tool calls.
      event.decision = { retry: true, delay: 0 };
    });

    async function verify(id, { outcome, phase, reason, justification }) {
      const state = active.get(id) ?? await stored(id);
      if (!state.applied) return "No active routing decision.";
      const info = await session(id);
      const settings = await policy();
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
        if (state.phases.includes(phase) && phase !== "critical") return "This phase was already routed in this task; continue or report the blocker.";
        if (state.task === "critical" && state.verification !== "pending" && state.verification !== "passed") {
          return "Resolve the critical verification finding before lowering the capability tier.";
        }
        chain = candidates(task, route);
      }
      const target = await pick(chain, route, optionsFor(state, {
        excluded: [...state.fallbacks, ...(changePhase ? [] : [state.applied, ...state.escalations, ...state.unsuitable])],
      }));
      if (!target) return "No further eligible model meets the capability, context and cost constraints. Report the blocker.";
      const current = modelOf(await session(id));
      if (current !== state.applied || selectionChanged(selection(await history(id)), state.selectionID)) return "Model selection changed; routing preserved it.";
      if (changePhase) {
        state.phases.push(phase);
        state.unsuitable = [];
      } else {
        state.escalations.push(target);
        if (!reassess) state.unsuitable.push(current);
      }
      const switched = current !== target;
      state.task = task;
      state.failures = 0;
      state.verification = "pending";
      await apply(id, state, target, reassess ? `reassess-${reason}` : `verification-${outcome}`, current);
      await save(id, state);
      return switched ? `Next model step uses ${target}. Continue from the evidence already in context.` :
        `Phase ${task} recorded; the current model is still suitable.`;
    }

    await ctx.tool.transform((editor) => editor.add({
      name: "routing_checkpoint",
      description: "Record task-boundary evidence or request routing reassessment. For reassess, choose a phase, reason category and concise justification; for failed, make at most one targeted fix before reporting another failure. Use passed only when the task is verified.",
      options: { codemode: false },
      input: { type: "object", properties: {
        outcome: { enum: ["passed", "failed", "blocked", "review-unresolved", "reassess"] },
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
        if (profiles.has(option)) await ctx.storage.set(profileKey, option);
        if (["auto", "free", "pin"].includes(option)) {
          const updated = { ...state, pinned: option === "pin", applied: modelOf(info), selectionID: selection(await history(sessionID)) };
          if (option !== "pin") updated.completed = true;
          await save(sessionID, updated);
          if (active.has(sessionID)) Object.assign(active.get(sessionID), updated);
        }
        const settings = await policy();
        const usage = "Usage: /routing status|models|auto|free|manual|pin";
        const status = await stored(sessionID);
        const eligible = unbox(await ctx.model.list()).filter((model) => permitted(model, settings)).map(modelKey);
        const verdict = option === "models" ? `Eligible in ${settings.profile}: ${eligible.join(", ") || "none"}.` :
          profiles.has(option) || ["status", "pin"].includes(option)
            ? `Routing: ${settings.profile}; selection: ${modelOf(info)}${status.pinned ? " (pinned)" : ""}${eligible.includes(base(modelOf(info))) ? "" : " (off or unavailable)"}; ChatGPT sign-in: ${settings.openaiOAuth ? "pinned" : "not pinned"}.`
            : usage;
        await ctx.session.synthetic({ sessionID, text: verdict, description: verdict, metadata: { routingStatus: true }, resume: false });
      },
    }));

    const events = new AbortController();
    const steps = new Map();
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: events.signal, types: ["session.step.started", "session.step.ended", "session.step.failed", "session.idle"] })) {
        const id = event.data.sessionID;
        const state = active.get(id);
        if (!state) continue;
        const messageID = event.data.assistantMessageID;
        if (event.type === "session.step.started") {
          steps.set(messageID, { model: modelKey(event.data.model), task: state.task, sessionID: id });
          continue;
        }
        if (event.type === "session.step.ended" || event.type === "session.step.failed") {
          const step = steps.get(messageID);
          steps.delete(messageID);
          if (!step) continue;
          log(id, "execution", { ...step, billing: billingClass(step.model), outcome: event.data.finish ?? "failed",
            tokens: event.data.tokens, cost: event.data.cost });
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
          log(id, "session-idle", { outcome: info.outcome, verification: state.verification, sessionTotals: info.tokens, sessionCost: info.cost });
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
