// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelInfo, Options } from "@anthropic-ai/claude-agent-sdk";
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Context,
  PromptSendInput,
  SelectionFact,
  SessionCreateInput,
  SessionFact,
  SessionFailureFact,
  SessionID,
  StartInput,
  StartResult,
  StopResult,
  StreamID,
} from "@otk/contract";
import { activityFact, failureFact } from "./activity.ts";
import { AdapterFailure, object, text, unavailable } from "./failure.ts";
import { PlaceFiles } from "./files.ts";
import { ClaudeHistory, historyPage } from "./history.ts";
import { decodeID, encodeID, isSessionID, promptUUID } from "./ids.ts";
import { LiveSession, PromptQueue, systemTiming, type Timing } from "./live.ts";
import { type Changes, Conversation } from "./messages.ts";
import { listedModel, ModelCatalog, modelCatalog } from "./models.ts";
import { chosen, promptContent, promptText } from "./prompt.ts";
import { RequestQueue } from "./requests.ts";
import {
  cliBehavior,
  launchOptions,
  loadSdk,
  type SdkFunctions,
} from "./sdk.ts";
import type { ClaudeProcess } from "./spawn.ts";
import { ClaudeStore, isAbsent } from "./store.ts";

/** One start of the adapter in one place. */
interface Life {
  controller: AbortController;
  stream: StreamID;
  process:
    & ClaudeProcess
    & NonNullable<
      StartInput["environment"]["facets"]["process"]
    >;
  sdk(): Promise<SdkFunctions>;
  history(): Promise<ClaudeHistory>;
  /** Sessions that exist only here until their first prompt. */
  fresh: Promise<Map<SessionID, SessionFact>>;
}

interface Failure {
  revision: number;
  message?: string;
}

const freshPrefix = "fresh/";

/** Load once; a failed load can be tried again. */
function lazy<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () =>
    value ??= load().catch((cause) => {
      value = undefined;
      throw cause;
    });
}

/** Claude Code in one place. Reads use its session files and never start it;
 * the first prompt of a session does. */
export class ClaudeAdapter implements Adapter {
  readonly #held = new Set<SessionID>();
  readonly #snapshotted = new Set<SessionID>();
  readonly #live = new Map<SessionID, LiveSession>();
  readonly #opening = new Map<SessionID, Promise<LiveSession>>();
  readonly #facts = new Map<SessionID, SessionFact>();
  readonly #failures = new Map<SessionID, Failure>();
  readonly #models: ModelCatalog;
  readonly #requests: RequestQueue;
  #revision = 0;
  #life?: Life;

  constructor(
    private readonly context: Context,
    private readonly load: () => Promise<SdkFunctions> = loadSdk,
    private readonly timing: Timing = systemTiming,
  ) {
    this.#models = new ModelCatalog(context, () => this.#readModels());
    this.#requests = new RequestQueue((input) => {
      const stream = this.#life?.stream;
      if (stream) context.report.requests({ stream, ...input });
    }, () => this.#now());
  }

  readonly sessions: Adapter["sessions"] = {
    identities: async ({ ids }, { signal }) => {
      const life = this.#active(), owned = this.#signal(signal);
      const fresh = await life.fresh;
      const found = await (await life.history()).find(ids, owned);
      const known = new Set(found.map(({ id }) => id));
      const extra = ids.flatMap((id) => {
        const fact = known.has(id) ? undefined : fresh.get(id);
        return fact ? [fact] : [];
      });
      return {
        items: [...found, ...extra].map(({ id, workspace, parentID }) => ({
          id,
          workspace,
          parentID,
        })),
      };
    },
    get: async ({ id }, { signal }) => ({
      session: this.#described(await this.#session(id, this.#signal(signal))),
    }),
    list: async (input, { signal }) => {
      const life = this.#active(), owned = this.#signal(signal);
      const history = await life.history();
      if (input.parentID) {
        return { items: await history.children(input.parentID, owned) };
      }
      const fresh = await life.fresh;
      return await history.list(input, [...fresh.values()], owned);
    },
    children: async ({ id }, { signal }) => {
      const life = this.#active();
      if ((await life.fresh).has(id)) return { items: [] };
      return {
        items: await (await life.history()).children(id, this.#signal(signal)),
      };
    },
  };

  readonly messages: Adapter["messages"] = {
    list: async ({ id, before }, { signal }) =>
      historyPage(await this.#conversation(id, this.#signal(signal)), before),
    get: async ({ id, messageID }, { signal }) => {
      const conversation = await this.#conversation(id, this.#signal(signal));
      const message = conversation.messages.find(({ id }) => id === messageID);
      return message ? { message } : {};
    },
  };

  readonly capabilities: AdapterCapabilities = {
    "sessions.create": {
      idempotency: "none",
      create: (input, call) => this.#create(input, call),
    },
    "sessions.live": {
      hold: async ({ ids }, { signal }) => {
        for (const id of ids) {
          if (isSessionID(id)) await this.#hold(id, this.#signal(signal));
        }
        return {};
      },
      release: ({ ids }) => {
        for (const id of ids) {
          this.#held.delete(id);
          if (!this.#live.has(id)) this.#snapshotted.delete(id);
          this.#closeIdle(id);
        }
        return Promise.resolve({});
      },
    },
    prompt: {
      send: (input, call) => this.#send(input, call),
      abort: async ({ id }, { operation, signal }) => {
        const live = this.#live.get(id) ?? await this.#opening.get(id);
        if (!live) return {};
        await operation?.beforeEffect();
        signal.throwIfAborted();
        await live.stop();
        return {};
      },
      findSubmission: async ({ id, correlation }, { signal }) => {
        const receipt = await this.#receipt(
          id,
          correlation,
          this.#signal(signal),
        );
        return receipt ? { receipt } : {};
      },
      checkSubmission: async ({ id, correlation }, { signal }) => {
        try {
          const receipt = await this.#receipt(
            id,
            correlation,
            this.#signal(signal),
          );
          return receipt ? { state: "present", receipt } : { state: "absent" };
        } catch {
          signal.throwIfAborted();
          return { state: "unavailable" };
        }
      },
    },
    permissions: {
      list: ({ id }) =>
        Promise.resolve({ items: this.#requests.list(id, "permission") }),
      reply: (input, call) => this.#requests.reply(input, call),
    },
    questions: {
      list: ({ id }) =>
        Promise.resolve({ items: this.#requests.list(id, "question") }),
      answer: (input, call) => this.#requests.answer(input, call),
    },
    "prompt.delivery": {
      queue: "after-idle",
      steer: true,
      recall: "before-handoff",
      interruptScope: "session",
      shellPrompt: false,
    },
    "catalogs.directory": {
      watch: (_input, { signal }) => this.#models.watch(this.#signal(signal)),
      demand: (input, { signal }) =>
        this.#models.demand(input, this.#signal(signal)),
      refresh: async () => {
        this.#active();
        await this.#models.refresh();
        return {};
      },
    },
    "catalogs.session": {
      models: async (_input, { signal }) => {
        await this.#models.demand(
          {
            workspace: { kind: "home" },
            intent: "consumer",
            kinds: ["models"],
          },
          this.#signal(signal),
        );
        return modelCatalog(this.#models.models);
      },
    },
  };

  start({ environment }: StartInput): Promise<StartResult> {
    if (this.#life) throw new Error("Claude Code adapter already started");
    const { process } = environment.facets;
    if (!process?.pipe) {
      return Promise.reject(
        unavailable("Claude Code needs to run programs in the container."),
      );
    }
    const { report } = this.context, { stream } = report.open({});
    const controller = new AbortController(), sdk = lazy(this.load);
    const files = new PlaceFiles(process);
    this.#life = {
      controller,
      stream,
      process: process as Life["process"],
      sdk,
      history: lazy(async () => {
        const functions = await sdk();
        return new ClaudeHistory(new ClaudeStore(files, functions), functions);
      }),
      fresh: this.#storedFresh(controller.signal),
    };
    report.status({
      state: "connected",
      problem: null,
      lifecycle: { survivesRestart: false },
    });
    report.projects({ stream, authority: "unknown" });
    report.sessions({ stream, bootstrapped: true });
    return Promise.resolve({});
  }

  async stop(): Promise<StopResult> {
    const life = this.#life;
    if (!life) return {};
    const running = [...this.#live.values()];
    await Promise.all(running.map((live) => live.close(true)));
    this.#life = undefined;
    life.controller.abort();
    this.#live.clear();
    this.#opening.clear();
    this.#held.clear();
    this.#snapshotted.clear();
    this.#facts.clear();
    this.context.report.close({ stream: life.stream });
    return {};
  }

  retire(): Promise<StopResult> {
    return this.stop();
  }

  #active(): Life {
    if (!this.#life) throw unavailable();
    return this.#life;
  }

  #signal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([this.#active().controller.signal, signal]);
  }

  #now(): number {
    return this.context.clock?.now({}, {
      signal: this.#life?.controller.signal ?? AbortSignal.abort(),
    }).now ?? Date.now();
  }

  async #storedFresh(signal: AbortSignal) {
    const fresh = new Map<SessionID, SessionFact>();
    const rows = await this.context.storage?.scan({ prefix: freshPrefix }, {
      signal,
    }).catch(() => undefined);
    for (const { value } of rows?.items ?? []) {
      const id = text(object(value)?.id);
      if (id && isSessionID(id)) fresh.set(id, value as SessionFact);
    }
    return fresh;
  }

  /** The session as stored, or as created here and not used yet. */
  async #session(id: SessionID, signal: AbortSignal): Promise<SessionFact> {
    decodeID(id);
    const life = this.#active();
    try {
      const fact = await (await life.history()).get(id, signal);
      const fresh = await life.fresh;
      if (fresh.delete(id)) {
        void this.context.storage?.delete({ key: freshPrefix + id }, {
          signal: AbortSignal.timeout(10_000),
        }).catch(() => {});
      }
      this.#facts.set(id, fact);
      return fact;
    } catch (error) {
      const fresh = isAbsent(error) && (await life.fresh).get(id);
      if (!fresh) throw error;
      this.#facts.set(id, fresh);
      return fresh;
    }
  }

  async #conversation(id: SessionID, signal: AbortSignal) {
    const life = this.#active(), live = this.#live.get(id);
    if (live) return live.conversation;
    try {
      return await (await life.history()).conversation(id, signal);
    } catch (error) {
      if (isAbsent(error) && (await life.fresh).has(id)) {
        return new Conversation();
      }
      throw error;
    }
  }

  /** A session with what only this process knows about it. */
  #described(fact: SessionFact): SessionFact {
    const { id } = fact, live = this.#live.get(id);
    const failure = this.#failure(id);
    const selection = live?.current ?? fact.selection;
    return {
      ...fact,
      ...(selection && { selection }),
      ...(failure && { failure }),
      activity: activityFact(id, {
        run: live?.turn,
        tasks: live?.tasks,
        terminal: live?.terminal,
        retry: live?.retry,
        cause: live?.problem,
      }),
      activityAuthority: "current",
    };
  }

  #failure(id: SessionID): SessionFailureFact | undefined {
    const known = this.#failures.get(id);
    return known && failureFact(known.revision, known.message);
  }

  #publish(id: SessionID, changes: Changes) {
    const life = this.#life;
    if (!life || !this.#snapshotted.has(id)) return;
    this.context.report.transcript({
      stream: life.stream,
      session: id,
      ...changes,
    });
  }

  #publishSession(id: SessionID) {
    const life = this.#life, fact = this.#facts.get(id);
    if (!life || !fact) return;
    this.context.report.sessions({
      stream: life.stream,
      upsert: [this.#described(fact)],
    });
  }

  #snapshot(id: SessionID, conversation: Conversation) {
    if (!this.#life || this.#snapshotted.has(id)) return;
    this.#snapshotted.add(id);
    this.#publish(id, {
      snapshot: { messages: conversation.messages, complete: true },
      state: {
        selection: this.#live.get(id)?.current ?? this.#selection(conversation),
      },
    });
  }

  /** What the last reply was made with, for the next prompt. */
  #selection(conversation: Conversation): SelectionFact {
    const model = conversation.lastModel;
    return model ? { model: listedModel(this.#models.models, model) } : {};
  }

  async #hold(id: SessionID, signal: AbortSignal) {
    const { stream } = this.#active();
    this.#held.add(id);
    await this.#session(id, signal);
    const conversation = this.#snapshotted.has(id)
      ? undefined
      : await this.#conversation(id, signal);
    if (this.#life?.stream !== stream || !this.#held.has(id)) return;
    this.#publishSession(id);
    if (conversation) this.#snapshot(id, conversation);
  }

  async #create(
    { workspace, title, parentID, model }: SessionCreateInput,
    { signal, operation }: Call,
  ) {
    const directory = workspace.path;
    if (parentID) {
      throw new AdapterFailure(
        "unsupported",
        "Claude Code starts its subagents itself.",
      );
    }
    if (
      workspace.kind !== "directory" || !directory?.startsWith("/") ||
      directory.includes("\0")
    ) throw new AdapterFailure("params", "A session directory is required.");
    const life = this.#active(), fresh = await life.fresh;
    await operation?.beforeEffect();
    signal.throwIfAborted();
    const now = this.#now(), id = encodeID(crypto.randomUUID());
    const session: SessionFact = {
      id,
      workspace: { kind: "directory", path: directory },
      nativeProject: directory,
      title: title || "Untitled session",
      created: now,
      updated: now,
      archived: false,
      ...(model && { selection: { model } }),
    };
    await this.context.storage?.put(
      { key: freshPrefix + id, value: session },
      { signal: this.#signal(signal) },
    );
    fresh.set(id, session);
    this.#facts.set(id, session);
    this.#publishSession(id);
    return { session: this.#described(session) };
  }

  async #send(input: PromptSendInput, { signal, operation }: Call) {
    const { id, correlation, delivery, mode, selection } = input;
    const { agent } = decodeID(id);
    if (agent !== undefined || mode !== undefined && mode !== "normal") {
      throw new AdapterFailure(
        "unsupported",
        agent === undefined
          ? "Claude Code takes only normal prompts."
          : "A subagent only takes work from the session that started it.",
      );
    }
    const content = promptContent(input.parts);
    if (!content.length) {
      throw new AdapterFailure("params", "The prompt is empty.");
    }
    if (/^\/(?:clear|reset|new)\b/.test(promptText(content))) {
      throw new AdapterFailure(
        "unsupported",
        "Create a new session instead of clearing this one.",
      );
    }
    const blocked = (blocker: "native-busy" | "selection-needs-idle") => ({
      correlation,
      state: "blocked" as const,
      blocker,
    });
    const running = this.#live.get(id), steer = delivery === "steer";
    if (running && !running.over && !running.settled) {
      if (!steer) return blocked("native-busy");
      if (running.selects(selection)) return blocked("selection-needs-idle");
    }
    const live = await this.#open(id, selection, this.#signal(signal));
    await live.select(selection);
    await operation?.beforeEffect();
    signal.throwIfAborted();
    if (!live.settled && !steer) return blocked("native-busy");
    this.#clearFailure(id);
    const uuid = await promptUUID(correlation);
    const sent = live.send({ uuid, correlation, content }, steer);
    const state = await (operation?.wait({ until: sent }) ?? sent);
    return { correlation, message: uuid, state };
  }

  async #receipt(id: SessionID, correlation: string, signal: AbortSignal) {
    const uuid = await promptUUID(correlation), live = this.#live.get(id);
    if (live?.pending(uuid)) {
      return { correlation, message: uuid, state: "accepted" as const };
    }
    return (await this.#conversation(id, signal)).has(uuid)
      ? { correlation, message: uuid, state: "started" as const }
      : undefined;
  }

  async #open(
    id: SessionID,
    selection: SelectionFact | undefined,
    signal: AbortSignal,
  ): Promise<LiveSession> {
    const running = this.#live.get(id);
    if (running && !running.over) return running;
    await running?.done;
    const opening = this.#opening.get(id);
    if (opening) return await opening;
    const work = this.#launch(id, selection, signal).finally(() =>
      this.#opening.delete(id)
    );
    this.#opening.set(id, work);
    return await work;
  }

  async #executable(signal: AbortSignal): Promise<string> {
    const { path } = await this.#active().process.which({ name: "claude" }, {
      signal,
    });
    if (path) return path;
    throw new AdapterFailure(
      "dependency-missing",
      "claude is not installed here.",
      "unavailable",
    );
  }

  async #launch(
    id: SessionID,
    selection: SelectionFact | undefined,
    signal: AbortSignal,
  ): Promise<LiveSession> {
    const life = this.#active(), { session } = decodeID(id);
    const fact = await this.#session(id, signal);
    const isNew = (await life.fresh).has(id);
    const [sdk, executable, conversation] = await Promise.all([
      life.sdk(),
      this.#executable(signal),
      this.#conversation(id, signal),
    ]);
    signal.throwIfAborted();
    const wanted = {
      ...fact.selection,
      ...(selection?.model && { model: selection.model }),
      ...(selection?.variant && { variant: selection.variant }),
    };
    const { model, effort } = chosen(wanted);
    const live = new LiveSession(
      conversation,
      {
        now: () => this.#now(),
        publish: (changes) => this.#publish(id, changes),
        activity: () => this.#activity(id),
        ended: () => this.#ended(id, live),
        stored: async (uuid) =>
          (await (await life.history()).conversation(
            id,
            life.controller.signal,
          ))
            .has(uuid),
        observe: (frame) => this.#observe(frame),
      },
      (prompt) =>
        sdk.query({
          prompt,
          options: {
            ...launchOptions({
              process: life.process,
              executable,
              lifetime: life.controller.signal,
            }),
            ...cliBehavior,
            cwd: fact.workspace?.path,
            ...(isNew ? { sessionId: session } : { resume: session }),
            includePartialMessages: true,
            canUseTool: this.#requests.asks(id),
            ...(model && { model }),
            ...(effort && { effort: effort as Options["effort"] }),
          },
        }),
      wanted,
      this.timing,
    );
    this.#live.set(id, live);
    this.#snapshot(id, conversation);
    return live;
  }

  #observe(frame: Record<string, unknown>) {
    const version = frame.subtype === "init" && text(frame.claude_code_version);
    if (version) this.context.report.status({ runtimeVersion: version });
  }

  #activity(id: SessionID) {
    const live = this.#live.get(id), fact = this.#facts.get(id);
    if (!live || !fact) return;
    this.#facts.set(id, {
      ...fact,
      updated: Math.max(fact.updated ?? 0, this.#now()),
    });
    if (live.problem && live.terminal) this.#fail(id, live.problem);
    this.#publishSession(id);
    if (live.turn || !live.terminal) return;
    void this.#refresh(id);
    this.#closeIdle(id);
  }

  /** The first turn gives a session its name. */
  async #refresh(id: SessionID) {
    const life = this.#life;
    if (!life) return;
    try {
      await this.#session(id, life.controller.signal);
    } catch {
      return; // The next read tells what is wrong.
    }
    if (this.#life === life) this.#publishSession(id);
  }

  #fail(id: SessionID, message: string) {
    if (this.#failures.get(id)?.message === message) return;
    this.#setFailure(id, message);
  }

  #clearFailure(id: SessionID) {
    if (this.#failures.get(id)?.message !== undefined) this.#setFailure(id);
  }

  #setFailure(id: SessionID, message?: string) {
    this.#revision = Math.max(this.#now(), this.#revision + 1);
    this.#failures.set(id, { revision: this.#revision, message });
    this.#publish(id, { state: { failure: this.#failure(id) } });
  }

  #closeIdle(id: SessionID) {
    const live = this.#live.get(id);
    if (live?.idle && !live.over && !this.#held.has(id)) void live.close();
  }

  #ended(id: SessionID, live: LiveSession) {
    if (this.#live.get(id) !== live) return;
    this.#requests.retire(id);
    this.#live.delete(id);
    this.#publishSession(id);
    if (!this.#held.has(id)) this.#snapshotted.delete(id);
  }

  /** The list needs a running `claude`, but no session and no prompt. */
  async #readModels(): Promise<ModelInfo[]> {
    const life = this.#active();
    const signal = AbortSignal.any([
      life.controller.signal,
      AbortSignal.timeout(60_000),
    ]);
    const [sdk, executable, home] = await Promise.all([
      life.sdk(),
      this.#executable(signal),
      life.process.env({ name: "HOME" }, { signal }),
    ]);
    const prompt = new PromptQueue();
    const query = sdk.query({
      prompt,
      options: {
        ...launchOptions({
          process: life.process,
          executable,
          lifetime: signal,
        }),
        settingSources: ["user"],
        strictMcpConfig: true,
        persistSession: false,
        cwd: home.value,
      },
    });
    try {
      return await query.supportedModels();
    } finally {
      prompt.end();
      query.close();
    }
  }
}
