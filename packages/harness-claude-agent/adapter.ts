// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Context,
  SessionFact,
  SessionID,
  StartInput,
  StartResult,
  StopResult,
  StreamID,
} from "@otk/contract";
import { unavailable } from "./failure.ts";
import { PlaceFiles } from "./files.ts";
import { ClaudeHistory, historyPage } from "./history.ts";
import { loadSdk } from "./sdk.ts";
import { ClaudeStore, type SessionFunctions } from "./store.ts";

/** One start of the adapter in one place. */
interface Life {
  controller: AbortController;
  stream: StreamID;
  history: Promise<ClaudeHistory>;
}

/** Claude Code in one place. Reads use its session files and never start it. */
export class ClaudeAdapter implements Adapter {
  readonly #held = new Set<SessionID>();
  readonly #snapshotted = new Set<SessionID>();
  #life?: Life;

  constructor(
    private readonly context: Context,
    private readonly sdk: () => Promise<SessionFunctions> = loadSdk,
  ) {}

  readonly sessions: Adapter["sessions"] = {
    identities: async ({ ids }, { signal }) => ({
      items: (await (await this.#history()).find(ids, this.#signal(signal)))
        .map(({ id, workspace, parentID }) => ({ id, workspace, parentID })),
    }),
    get: async ({ id }, { signal }) => ({
      session: await this.#session(id, signal),
    }),
    list: async (input, { signal }) => {
      const history = await this.#history();
      return input.parentID
        ? {
          items: await history.children(input.parentID, this.#signal(signal)),
        }
        : await history.list(input, [], this.#signal(signal));
    },
    children: async ({ id }, { signal }) => ({
      items: await (await this.#history()).children(id, this.#signal(signal)),
    }),
  };

  readonly messages: Adapter["messages"] = {
    list: async ({ id, before }, { signal }) =>
      historyPage(await this.#conversation(id, signal), before),
    get: async ({ id, messageID }, { signal }) => {
      const conversation = await this.#conversation(id, signal);
      const message = conversation.messages.find(({ id }) => id === messageID);
      return message ? { message } : {};
    },
  };

  get capabilities(): AdapterCapabilities {
    return {
      "sessions.live": {
        hold: async ({ ids }, { signal }) => {
          for (const id of ids) await this.#hold(id, signal);
          return {};
        },
        release: ({ ids }) => {
          for (const id of ids) {
            this.#held.delete(id);
            this.#snapshotted.delete(id);
          }
          return Promise.resolve({});
        },
      },
    };
  }

  start({ environment }: StartInput): Promise<StartResult> {
    if (this.#life) throw new Error("Claude Code adapter already started");
    const { process } = environment.facets;
    if (!process?.pipe) {
      return Promise.reject(
        unavailable("Claude Code needs to run programs in the container."),
      );
    }
    const { report } = this.context;
    const { stream } = report.open({});
    const files = new PlaceFiles(process);
    let history: Promise<ClaudeHistory> | undefined;
    const load = () =>
      history ??= this.sdk().then((sdk) =>
        new ClaudeHistory(new ClaudeStore(files, sdk), sdk)
      ).catch((cause) => {
        history = undefined;
        throw cause;
      });
    this.#life = {
      controller: new AbortController(),
      stream,
      get history() {
        return load();
      },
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

  stop(): Promise<StopResult> {
    const life = this.#life;
    this.#life = undefined;
    this.#held.clear();
    this.#snapshotted.clear();
    if (life) {
      life.controller.abort();
      this.context.report.close({ stream: life.stream });
    }
    return Promise.resolve({});
  }

  retire(): Promise<StopResult> {
    return this.stop();
  }

  #active(): Life {
    if (!this.#life) throw unavailable();
    return this.#life;
  }

  #history(): Promise<ClaudeHistory> {
    return this.#active().history;
  }

  #signal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([this.#active().controller.signal, signal]);
  }

  async #session(id: SessionID, signal: AbortSignal): Promise<SessionFact> {
    return await (await this.#history()).get(id, this.#signal(signal));
  }

  async #conversation(id: SessionID, signal: AbortSignal) {
    return await (await this.#history()).conversation(id, this.#signal(signal));
  }

  async #hold(id: SessionID, signal: AbortSignal) {
    const { stream } = this.#active();
    this.#held.add(id);
    const session = await this.#session(id, signal);
    const conversation = this.#snapshotted.has(id)
      ? undefined
      : await this.#conversation(id, signal);
    if (this.#life?.stream !== stream || !this.#held.has(id)) return;
    this.context.report.sessions({
      stream,
      upsert: [{
        ...session,
        activity: { session: id, state: "idle" },
        activityAuthority: "current",
      }],
    });
    if (!conversation) return;
    this.#snapshotted.add(id);
    this.context.report.transcript({
      stream,
      session: id,
      snapshot: { messages: conversation.messages, complete: true },
    });
  }
}
