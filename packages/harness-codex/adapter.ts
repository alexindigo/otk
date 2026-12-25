// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Context,
  EnvironmentView,
  Registration,
  RetireResult,
  SessionFact,
  SessionID,
  SessionsListInput,
  StartInput,
  StartResult,
  StopResult,
  StreamID,
} from "@otk/contract";
import { Account } from "./account.ts";
import { Actions } from "./actions.ts";
import { Catalogs } from "./catalogs.ts";
import {
  AdapterFailure,
  isThreadMissing,
  nativeFailure,
  sessionMissing,
} from "./failure.ts";
import { Conversation } from "./conversation.ts";
import { ThreadHistory } from "./history.ts";
import { codexSessionID as ids, sessionCode } from "./ids.ts";
import { CodexLink, linkUnavailable } from "./link.ts";
import type { Defer } from "./live.ts";
import { checkDependencies, codexArgv, handshake } from "./profile.ts";
import { Recall } from "./recall.ts";
import { Requests } from "./requests.ts";
import {
  childSessions,
  namedSessions,
  sessionFact,
  sessionPage,
} from "./sessions.ts";
import { type ThreadRecord, Threads } from "./threads.ts";
import { object, type ObjectValue } from "./values.ts";

export type Timing = { requestms?: number; launchms?: number; defer?: Defer };

/** One started instance: its place, its child and its report stream. */
type Run = {
  life: AbortController;
  link: CodexLink;
  stream: StreamID;
};

export class CodexAdapter implements Adapter {
  readonly #history: ThreadHistory;
  readonly #threads: Threads;
  readonly #conversation: Conversation;
  readonly #requests: Requests;
  readonly #catalogs = new Catalogs((method, params, signal) =>
    this.#read(method, params, signal)
  );
  readonly #recall: Recall;
  readonly #account = new Account({
    read: (method, params, signal) => this.#read(method, params, signal),
    restart: async (signal) => {
      if (this.#threads.idle) await this.#run?.link.restart(signal);
    },
  });
  #run?: Run;

  constructor(
    readonly context: Context,
    private readonly timing: Timing = {},
  ) {
    this.#history = new ThreadHistory({
      read: (method, params, signal) => this.#read(method, params, signal),
      empty: (thread) => this.#threads.records.get(thread)?.fresh === true,
      followed: (thread) => this.#threads.followed(thread),
    });
    this.#threads = new Threads({
      report: context.report,
      history: this.#history,
      now: () => this.#now(),
      stale: (record) => void this.#refresh(record),
      defer: timing.defer,
    });
    this.#recall = new Recall({
      read: (method, params, signal) => this.#read(method, params, signal),
      history: this.#history,
      now: () => this.#now(),
      skipped: () => {
        context.log({ text: "Skipped a Codex session in prompt history." });
      },
    });
    this.#conversation = new Conversation({
      restored: (parts, signal) => this.#recall.restored(parts, signal),
      threads: this.#threads,
      history: this.#history,
      ready: async (signal) => {
        await this.#account.lookAgain(signal);
        return await this.#ready(signal);
      },
      peer: () => this.#run?.link.peer,
      budget: () => this.#budget(),
      session: (id, signal) => this.#session(id, signal),
    });
    this.#requests = new Requests({
      report: context.report,
      stream: () => this.#run?.stream,
      now: () => this.#now(),
      tool: (thread, turn, item) => this.#threads.tool(thread, turn, item),
    });
    this.capabilities = this.#capabilities();
  }

  readonly sessions: Adapter["sessions"] = {
    identities: async ({ ids: keys }, { signal }) => ({
      items: [
        ...this.#fresh({}).filter(({ id }) => keys.includes(id)),
        ...await namedSessions(this.#reader(signal), keys),
      ].map(({ id, workspace, parentID }) => ({ id, workspace, parentID })),
    }),
    get: async ({ id }, { signal }) => ({
      session: this.#threads.adopt(await this.#session(id, signal)),
    }),
    list: async (input, { signal }) => {
      const page = await sessionPage(this.#reader(signal), input);
      return {
        ...page,
        items: [...this.#fresh(input), ...page.items].map((fact) =>
          this.#threads.adopt(fact)
        ),
      };
    },
    children: async ({ id }, { signal }) => ({
      items: (await childSessions(this.#reader(signal), id)).map((fact) =>
        this.#threads.adopt(fact)
      ),
    }),
  };

  readonly messages: Adapter["messages"] = {
    list: (input, { signal }) => this.#history.messages(input, signal),
    get: async ({ id, messageID }, { signal }) => ({
      message: await this.#history.find(id, messageID, signal),
    }),
  };

  readonly capabilities: AdapterCapabilities;

  #capabilities(): AdapterCapabilities {
    return {
      "sessions.create": {
        idempotency: "none",
        create: async (input, call) => ({
          session: await this.#conversation.create(input, call),
        }),
      },
      "sessions.live": {
        hold: async ({ ids: keys }, { signal }) => {
          for (const id of keys) await this.#conversation.hold(id, signal);
          return {};
        },
        // Events of a loaded thread cost nothing extra to follow.
        release: () => Promise.resolve({}),
      },
      prompt: {
        send: (input, call) => this.#conversation.send(input, call),
        abort: (input, call) => this.#conversation.abort(input, call),
        findSubmission: (input, call) => this.#conversation.find(input, call),
        checkSubmission: (input, call) => this.#conversation.check(input, call),
      },
      permissions: {
        list: ({ id }, call) => this.#requests.list("permission", id, call),
        reply: (input, call) => this.#requests.reply(input, call),
      },
      questions: {
        list: ({ id }, call) => this.#requests.list("question", id, call),
        answer: (input, call) => this.#requests.answer(input, call),
      },
      "prompt.delivery": {
        queue: "after-idle",
        steer: true,
        recall: "before-handoff",
        interruptScope: "session",
        commandIdentity: false,
        shellPrompt: false,
      },
      providers: this.#account.capability,
      history: this.#recall,
      "catalogs.session": {
        models: async ({ id }, { signal }) => {
          const { selection } = await this.#session(id, signal);
          const live = this.#threads.records.get(ids.decode(id));
          return await this.#catalogs.session(
            live?.fact.selection ?? selection ?? {},
            signal,
          );
        },
      },
      "catalogs.directory": {
        watch: ({ workspace }, { signal }) =>
          this.#catalogs.watch(workspace.path, signal),
        demand: () => Promise.resolve({}),
        refresh: () => {
          this.#accountChanged();
          return Promise.resolve({});
        },
      },
      "sessions.actions": new Actions({
        threads: this.#threads,
        history: this.#history,
        conversation: this.#conversation,
        ready: (signal) => this.#ready(signal),
      }),
    };
  }

  /** Who is signed in decides which models Codex offers. */
  #accountChanged() {
    this.#catalogs.forget();
    this.context.report.status({
      changed: ["providers", "catalogs.directory"],
    });
  }

  async start(
    { environment }: StartInput,
    { signal }: Call,
  ): Promise<StartResult> {
    if (this.#run) throw new Error("Codex adapter already started");
    const life = new AbortController();
    const { report } = this.context;
    let version = "unknown", bootstrapped = false;
    report.status({ state: "connecting" });
    const { stream } = report.open({});
    const link = new CodexLink({
      pipe: (child) => this.#pipe(environment, child),
      handler: () => ({
        notification: (method, params) => {
          if (method === "account/updated") this.#accountChanged();
          this.#requests.notification(method, params);
          this.#threads.notification(link.peer, method, params);
        },
        request: (id, method, params) =>
          this.#requests.receive(id, method, params),
        dropped: (method) => {
          this.context.log({ text: `Ignored a malformed Codex ${method}.` });
        },
      }),
      initialize: async (peer, launch) => {
        version = await handshake(peer, launch);
        this.#account.observe(
          await peer.call("account/read", {}, launch).catch(() => {}),
        );
      },
      connected: () => {
        report.status({
          state: "connected",
          problem: null,
          runtimeVersion: version,
        });
        if (bootstrapped) return;
        bootstrapped = true;
        report.projects({ stream, authority: "unknown" });
        report.sessions({ stream, bootstrapped: true });
      },
      exited: () => {
        this.#catalogs.forget();
        this.#requests.clear();
        this.#threads.interrupted();
        report.status({ state: "connecting" });
      },
    }, this.timing.launchms);
    this.#run = { life, link, stream };
    this.#threads.open(stream);
    try {
      await link.ready(signal);
      return {};
    } catch (error) {
      await this.stop();
      signal.throwIfAborted();
      throw nativeFailure(error, false);
    }
  }

  async stop(): Promise<StopResult> {
    const run = this.#run;
    if (!run) return {};
    this.#requests.clear();
    this.#run = undefined;
    run.life.abort();
    this.#threads.interrupted();
    this.#threads.close();
    this.context.report.close({ stream: run.stream });
    await run.link.stop();
    return {};
  }

  retire(): Promise<RetireResult> {
    return this.stop();
  }

  async #pipe({ facets }: EnvironmentView, signal: AbortSignal) {
    if (!facets.process?.pipe) {
      throw new AdapterFailure(
        "dependency-missing",
        "Codex needs two-way process streams.",
        "unavailable",
      );
    }
    const run = await facets.process.pipe({ argv: codexArgv }, { signal });
    // Native diagnostics can quote prompts: drain them, never log them.
    void run.stderr.pipeTo(new WritableStream()).catch(() => {});
    return run;
  }

  #now(): number {
    const { signal } = this.#run?.life ?? new AbortController();
    return this.context.clock?.now({}, { signal }).now ?? Date.now();
  }

  #budget(): AbortSignal {
    const limit = AbortSignal.timeout(this.timing.requestms ?? 30_000);
    return this.#run ? AbortSignal.any([this.#run.life.signal, limit]) : limit;
  }

  #ready(signal: AbortSignal) {
    if (!this.#run) throw linkUnavailable();
    return this.#run.link.ready(signal);
  }

  /** Threads no native list has yet. */
  #fresh({ workspace, parentID, query, cursor }: SessionsListInput) {
    if (parentID || query || cursor) return [];
    return [...this.#threads.records.values()].filter(({ fresh, fact }) =>
      fresh && (!workspace?.path || fact.workspace?.path === workspace.path)
    ).map(({ fact }) => fact);
  }

  /** Native titles follow the first prompt and other clients' changes. */
  async #refresh(record: ThreadRecord) {
    try {
      this.#threads.adopt(
        await this.#session(record.fact.id, this.#budget()),
      );
      this.#threads.publish(record);
    } catch {
      // The next list or read brings the same values.
    }
  }

  /** A read, which is safe to repeat and never has a native effect. */
  async #read(
    method: string,
    params: ObjectValue,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      const peer = await this.#ready(signal);
      return await peer.call(
        method,
        params,
        AbortSignal.any([signal, this.#budget()]),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (isThreadMissing(error)) throw sessionMissing();
      throw nativeFailure(error, false);
    }
  }

  #reader(signal: AbortSignal) {
    return (method: string, params: ObjectValue) =>
      this.#read(method, params, signal);
  }

  async #session(id: SessionID, signal: AbortSignal): Promise<SessionFact> {
    const [listed] = await namedSessions(this.#reader(signal), [id]);
    if (listed) return listed;
    // A thread without a prompt yet is loaded but in no list.
    const result = object(
      await this.#read("thread/read", { threadId: ids.decode(id) }, signal),
    );
    return sessionFact(result?.thread, false);
  }
}

export const registration = {
  core: 1,
  kind: "codex-app-server",
  displayName: "Codex",
  description: "Runs Codex in containers where it is installed.",
  sessionCodes: { mint: sessionCode, accept: [sessionCode] },
  check: checkDependencies,
  create: (context: Context): Adapter => new CodexAdapter(context),
} satisfies Registration;
