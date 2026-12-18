import { appendFileSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import { availabilityChain, base, candidates, classify, contextFits, escalationChain, family, isContinuation, modelKey,
  modelRef, models, permitted, permittedEndpoint, privacyAllowed, retryAfter, verifiedChatGPTMethod } from "./policy.mjs";

const profiles = new Set(["balanced", "free-only", "manual"]);
const unbox = (value) => value?.data ?? value;
const unavailable = (error) =>
  [401, 402, 403, 404, 408, 429, 500, 502, 503, 504].includes(error.status) ||
  /^provider\.(rate-limit|quota|overloaded|unavailable|timeout|transport|model-not-found)$/.test(error.type);
const billingClass = (ref) => ref.startsWith("openai/") ? "chatgpt-subscription" :
  ref.startsWith("google/") ? "google-free-project" : "opencode-free";
const cooldowns = new Map();
const providerWide = (provider, status) => [401, 402, 403, 502, 503, 504].includes(status) ||
  (status === 429 && provider !== "opencode");
const phases = ["routine", "focused", "engineering", "explore", "subagent", "complex", "critical", "visual", "multimodal", "review"];
const reassessmentReasons = ["phase-change", "new-complexity", "architecture", "security", "data-integrity", "different-family", "modality", "verification"];
const implementation = new Set(["routine", "focused", "engineering", "subagent", "complex", "critical", "multimodal", "visual"]);

export default {
  id: "adaptive-model-routing",
  async setup(ctx) {
    const active = new Map();
    const workingSteps = new Map();
    const executed = new Map();
    const logFile = join(ctx.options.stateDirectory, "routing.jsonl");
    const readProfile = async () => {
      const saved = await ctx.storage.get("global-profile");
      return profiles.has(saved) ? saved : saved === undefined || saved === null ? "balanced" : "free-only";
    };
    const session = async (id) => unbox(await ctx.session.get({ sessionID: id }));
    const stateFor = (id) => `session/${id}`;
    const save = (id, state) => ctx.storage.set(stateFor(id), state);
    const stored = async (id) => (await ctx.storage.get(stateFor(id))) ?? {};
    const projectOf = (info) => {
      const project = ctx.location.project;
      return JSON.stringify([info.projectID, project.id === "global" ? info.location.directory : project.canonical ?? info.location.directory]);
    };
    const privacyKey = (project) => `privacy/${project}`;
    const privacy = async (project) => (await ctx.storage.get(privacyKey(project))) ?? {};
    const scopeKey = (id) => `scope/${id}`;
    const scopeOf = (id) => ctx.storage.get(scopeKey(id));
    const history = async (id) => unbox(await ctx.session.context({ sessionID: id }));
    const selection = (messages) => messages.findLast((message) => message.type === "model-switched")?.id ?? null;
    const selectionChanged = (latest, known) => latest !== null && latest !== known;
    const googleVerified = () => {
      const remaining = Date.parse(ctx.options.googleFreeVerifiedUntil) - Date.now();
      return remaining > 0 && remaining <= 31 * 86_400_000;
    };
    const log = (sessionID, event, fields) => {
      try {
        if (statSync(logFile, { throwIfNoEntry: false })?.size > 1_000_000) renameSync(logFile, `${logFile}.1`);
        appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), sessionID, event, ...fields }) + "\n");
      } catch {
        console.warn("[adaptive-model-routing] Could not write routing audit log");
      }
    };

    async function auth() {
      const [zen, openai, google] = await Promise.all(
        ["opencode", "openai", "google"].map((id) => ctx.integration.connection.active(id)),
      );
      return {
        zenConnected: !!zen,
        openaiOAuth: openai?.method === "oauth" && openai.id === ctx.options.chatGPTCredential,
        googleKey: googleVerified() && google?.method === "key" && google.id === ctx.options.googleFreeCredential &&
          typeof ctx.options.googleFreeCredential === "string",
      };
    }

    const initialAuth = await auth();
    // Registry filtering also covers non-chat selectors and disabled provider defaults.
    await ctx.model.transform((editor) => {
      for (const model of editor.list()) {
        // Keep the approved Google models in inventory to make the billing gate visible; request hooks enforce it.
        if (!permitted(model, { ...initialAuth, googleKey: true })) editor.remove(model.providerID, model.id);
      }
      const preferred = modelRef(models.deepHigh);
      editor.default.set(preferred.providerID, preferred.id);
    });

    async function policy(id, info) {
      info ??= await session(id);
      const project = projectOf(info);
      const [profile, account, pref, scope, parent] = await Promise.all([
        readProfile(), auth(), privacy(project), scopeOf(id), info.parentID ? scopeOf(info.parentID) : undefined,
      ]);
      const publicWork = privacyAllowed(pref, scope, project) &&
        (!info.parentID || privacyAllowed(pref, parent, project));
      return { ...account, profile, publicWork, freeOnly: profile === "free-only" };
    }

    async function initializeScope(id, info, messages) {
      if (await scopeOf(id)) return;
      const project = projectOf(info);
      const pref = await privacy(project);
      const fresh = !info.fork && info.time.created > (pref.approvedAt ?? Infinity) &&
        !messages.some(({ type, metadata }) =>
          !["model-switched", "agent-switched", "instructions"].includes(type) &&
          !(type === "synthetic" && metadata?.routingStatus === true));
      await ctx.storage.set(scopeKey(id), { project, approval: fresh ? pref.approvedAt : null });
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
      const parent = info.parentID && await stored(info.parentID);
      await initializeScope(id, info, messages);
      const settings = await policy(id, info);
      const current = modelOf(info);
      const inherited = info.parentID && current === parent?.applied;
      const selectionID = selection(messages);
      const previousRouterVersion = !Object.hasOwn(previous, "selectionID") && current === previous.applied;
      const changed = (selectionChanged(selectionID, previous.selectionID) && !previousRouterVersion) ||
        (current !== base(models.deepHigh) && current !== previous.applied);
      const pinned = !inherited && (changed || (previousRouterVersion ? previous.manual && !previous.auto : previous.pinned));
      const manual = settings.profile === "manual" || !!pinned;
      const media = new Set(followup(previous, event.prompt.text) ? previous.media ?? [] : []);
      for (const file of event.prompt.files ?? []) {
        const format = file.mediaType ?? file.mime ?? "";
        if (format.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(file.uri ?? "")) media.add("image");
        if (format === "application/pdf" || /\.pdf$/i.test(file.uri ?? "")) media.add("pdf");
        for (const type of ["audio", "video"]) if (format.startsWith(`${type}/`)) media.add(type);
      }
      const text = [event.prompt.text, ...(event.prompt.skills ?? []).map((skill) => skill.id ?? skill.name)].join("\n").trim();
      const continuing = followup(previous, event.prompt.text);
      const task = classify({ text, agent: info.agent, previous: continuing ? previous.task : undefined, media: media.size > 0 });
      const state = {
        task, pinned: !!pinned, selectionID, applied: current, media: [...media],
        estimate: bound(messages) + Buffer.byteLength(text),
        verification: continuing ? previous.verification ?? "pending" : "pending",
        failures: continuing ? previous.failures ?? 0 : 0,
        fallbacks: continuing ? previous.fallbacks ?? [] : [],
        escalations: continuing ? previous.escalations ?? [] : [],
        phases: continuing ? previous.phases ?? [] : [],
        completed: false,
      };
      if (!manual) {
        const route = task === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
        const initial = continuing && previous.applied ? [previous.applied] : candidates(task, route);
        const alternatives = continuing && state.escalations.length ? escalationChain(task, route, previous.applied) :
          availabilityChain(task, route, current);
        const target = await pick([...new Set([...initial, ...alternatives])], route,
          optionsFor(state, { excluded: state.fallbacks }));
        if (!target) {
          log(id, "blocked", { task, reason: "no-permitted-model-for-task" });
          throw new Error(`Routing: no suitable permitted model for ${task}. Check /routing status.`);
        }
        if (continuing && target !== previous.applied && state.escalations.length) state.escalations.push(target);
        await apply(id, state, target, continuing ? "resume-task" : "task-boundary", current);
      } else {
        const selectedModel = (unbox(await ctx.model.list())).find((model) => base(modelKey(model)) === base(current));
        if (!selectedModel || !permitted(selectedModel, settings)) {
          log(id, "blocked", { task, model: current, reason: "manual-selection-conflicts-with-cost-or-privacy-policy" });
          throw new Error("Routing: manual model conflicts with the active cost or privacy policy. Select a permitted model or use /routing auto.");
        }
        log(id, "route", { task, model: current, reason: "manual-selection" });
      }
      active.set(id, state);
      await save(id, state);
    });

    // Guard both resolved requests and transport. Never inspect or log credential values or prompts.
    await ctx.session.hook("model.request", async (event) => {
      const settings = await policy(event.sessionID);
      const model = unbox(await ctx.model.list()).find((entry) =>
        entry.id === event.model.id && entry.providerID === event.model.providerID);
      if (!model || !permitted(model, settings)) throw new Error("Routing: blocked unapproved model or credential.");
      if (event.kind !== "primary" && billingClass(modelKey(event.model)) === "chatgpt-subscription") {
        throw new Error("Routing: auxiliary inference cannot use ChatGPT subscription quota.");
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
    await ctx.tool.hook("execute.before", ({ sessionID }) => {
      const step = workingSteps.get(sessionID);
      if (step) step.toolStarted = true;
      const state = active.get(sessionID);
      if (state && implementation.has(state.task)) {
        const models = executed.get(sessionID) ?? new Set();
        models.add(base(state.applied));
        executed.set(sessionID, models);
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
      if (!permittedEndpoint(model.providerID, address, method, chatGPTMethod)) {
        throw new Error("Routing: blocked an unapproved inference endpoint.");
      }
      if (model.providerID === "google") {
        const connection = await ctx.integration.connection.active("google");
        const credential = googleVerified() && connection?.type === "credential" &&
          connection.id === ctx.options.googleFreeCredential && await ctx.integration.connection.resolve(connection);
        if (credential?.type !== "key" || headers.get("x-goog-api-key") !== credential.key || headers.has("authorization")) {
          throw new Error("Routing: Gemini must use the pinned, recently verified free-project key.");
        }
      }
    }
    await ctx.session.hook("http.request", ({ model, request }) =>
      transportGuard(model, request.url, request.method, request.headers));
    await ctx.session.hook("experimental.ws.handshake", ({ model, url, headers }) =>
      transportGuard(model, url, "WS", new Headers(headers)), { providerID: "openai" });
    await ctx.session.hook("title", (event) => {
      event.result = "Coding session";
    });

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
      const key = providerWide(event.model.providerID, event.error.status) ? event.model.providerID : failed;
      if ((cooldowns.get(key) ?? 0) < Date.now()) cooldowns.set(key, Date.now() + 60_000);
      log(id, "provider-failure", { model: modelKey(event.model), status: event.error.status, attempt: event.attempt });
      const state = active.get(id);
      const settings = await policy(id);
      if (!state || state.pinned || settings.profile === "manual") {
        if (event.attempt > 2) event.decision = { retry: false };
        return;
      }
      if (workingSteps.get(id)?.toolStarted || state.fallbacks.length >= 2 || base(state.applied) !== failed) {
        event.decision = { retry: false };
        return;
      }
      const info = await session(id);
      const route = state.task === "review" ? { ...settings, implementer: await implementers(id, info) } : settings;
      const chain = state.escalations.length ? escalationChain(state.task, route, state.applied) :
        availabilityChain(state.task, route, state.applied);
      const target = await pick(chain, route, optionsFor(state, { excluded: [failed, ...state.fallbacks, ...state.escalations] }));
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
      const settings = await policy(id, info);
      const reassess = outcome === "reassess";
      if (reassess && (!phases.includes(phase) || !reassessmentReasons.includes(reason) ||
          typeof justification !== "string" || !justification.trim() || justification.length > 240)) {
        return "Supply a phase, a reason category, and a concise justification (1–240 characters).";
      }
      if (reassess && (reason === "architecture" || reason === "security" || reason === "data-integrity")) phase = "critical";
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
        chain = [...candidates(task, route), ...availabilityChain(task, route, state.applied)];
      }
      const target = await pick(chain, route, optionsFor(state, {
        excluded: [...state.fallbacks, ...(changePhase ? [] : [state.applied, ...state.escalations])],
      }));
      if (!target) return "No further eligible model meets the capability, context, cost and privacy constraints. Report the blocker.";
      const current = modelOf(await session(id));
      if (current !== state.applied || selectionChanged(selection(await history(id)), state.selectionID)) return "Model selection changed; routing preserved it.";
      if (changePhase) state.phases.push(phase);
      else state.escalations.push(target);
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
      description: "Routing status, profiles, session pin/auto, and project privacy",
      execute: async ({ sessionID, prompt }) => {
        const option = prompt.text.trim().toLowerCase() || "status";
        const info = await session(sessionID);
        const project = projectOf(info);
        const state = await stored(sessionID);
        let note = "";
        if (profiles.has(option)) await ctx.storage.set("global-profile", option);
        if (["auto", "pin"].includes(option)) {
          const updated = { ...state, pinned: option === "pin", applied: modelOf(info), selectionID: selection(await history(sessionID)) };
          await save(sessionID, updated);
          if (active.has(sessionID)) active.get(sessionID).pinned = updated.pinned;
          if (option === "auto" && await readProfile() === "manual") await ctx.storage.set("global-profile", "balanced");
        }
        if (option === "privacy approve" || option === "public") {
          if (!(await privacy(project)).approvedAt) await ctx.storage.set(privacyKey(project), { approvedAt: Date.now() });
          note = " Start a new session with only vetted non-confidential context. Existing sessions are not widened.";
        }
        if (option === "privacy restrict") await ctx.storage.remove(privacyKey(project));
        if (option === "private") {
          await ctx.storage.set(scopeKey(sessionID), { project, private: true });
          note = " This session stays restricted.";
        }
        const settings = await policy(sessionID, info);
        const preference = (await privacy(project)).approvedAt ? "approved non-confidential" : "restricted";
      const scope = settings.publicWork ? "approved non-confidential" : "restricted";
        const usage = "Usage: /routing status|balanced|free-only|manual|pin|auto|private|privacy approve|privacy restrict";
        const status = await stored(sessionID);
        const selectionInfo = unbox(await ctx.model.list()).find((model) => modelKey(model) === base(modelOf(info)));
        const admissible = selectionInfo && permitted(selectionInfo, settings);
        const verdict = [...profiles, "status", "auto", "pin", "public", "private", "privacy approve", "privacy restrict"].includes(option)
          ? `Routing: ${settings.profile}; project: ${preference}; session: ${scope}; selection: ${modelOf(info)}${status.pinned ? " (pinned)" : ""}${admissible ? "" : " (blocked by policy or unavailable)"}; Gemini free-project check: ${settings.googleKey ? "current" : "required"}.${note}`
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
          if (event.type === "session.step.ended" && implementation.has(step.task)) {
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
