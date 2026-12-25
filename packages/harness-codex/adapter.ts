// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Call,
  Context,
  EnvironmentView,
  Registration,
  RetireResult,
  SessionFact,
  SessionID,
  StartInput,
  StartResult,
  StopResult,
  StreamID,
} from "@otk/contract";
import {
  AdapterFailure,
  isThreadMissing,
  nativeFailure,
  sessionMissing,
} from "./failure.ts";
import { ThreadHistory } from "./history.ts";
import { codexSessionID as ids, sessionCode } from "./ids.ts";
import { CodexLink, linkUnavailable } from "./link.ts";
import { checkDependencies, codexArgv, handshake } from "./profile.ts";
import { CodexError } from "./rpc.ts";
import {
  childSessions,
  namedSessions,
  sessionFact,
  sessionPage,
} from "./sessions.ts";
import { object, type ObjectValue } from "./values.ts";

export type Budgets = { requestms?: number; launchms?: number };

/** One started instance: its place, its child and its report stream. */
type Run = {
  life: AbortController;
  link: CodexLink;
  stream: StreamID;
};

export class CodexAdapter implements Adapter {
  readonly #history: ThreadHistory;
  #run?: Run;

  constructor(
    readonly context: Context,
    private readonly budgets: Budgets = {},
  ) {
    this.#history = new ThreadHistory({
      read: (method, params, signal) => this.#read(method, params, signal),
      empty: () => false,
      live: () => undefined,
    });
  }

  readonly sessions: Adapter["sessions"] = {
    identities: async ({ ids: keys }, { signal }) => ({
      items: (await namedSessions(this.#reader(signal), keys)).map(
        ({ id, workspace, parentID }) => ({ id, workspace, parentID }),
      ),
    }),
    get: async ({ id }, { signal }) => ({
      session: await this.#session(id, signal),
    }),
    list: (input, { signal }) => sessionPage(this.#reader(signal), input),
    children: async ({ id }, { signal }) => ({
      items: await childSessions(this.#reader(signal), id),
    }),
  };

  readonly messages: Adapter["messages"] = {
    list: (input, { signal }) => this.#history.messages(input, signal),
    get: async ({ id, messageID }, { signal }) => ({
      message: await this.#history.find(id, messageID, signal),
    }),
  };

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
        notification() {},
        request: () => Promise.reject(new CodexError(-32601)),
        dropped: (method) => {
          this.context.log({ text: `Ignored a malformed Codex ${method}.` });
        },
      }),
      initialize: async (peer, launch) => {
        version = await handshake(peer, launch);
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
      exited: () => report.status({ state: "connecting" }),
    }, this.budgets.launchms);
    this.#run = { life, link, stream };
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
    this.#run = undefined;
    if (!run) return {};
    run.life.abort();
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

  /** A read, which is safe to repeat and never has a native effect. */
  async #read(
    method: string,
    params: ObjectValue,
    signal: AbortSignal,
  ): Promise<unknown> {
    const run = this.#run;
    if (!run) throw linkUnavailable();
    try {
      const peer = await run.link.ready(signal);
      return await peer.call(
        method,
        params,
        AbortSignal.any([
          signal,
          run.life.signal,
          AbortSignal.timeout(this.budgets.requestms ?? 30_000),
        ]),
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
