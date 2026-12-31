// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { ReadState } from "./collection-state.ts";
import {
  type FailureTarget,
  randomID,
  type SignInTerminal,
  type TerminalInfo,
  type TerminalTarget,
} from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import {
  browserEnvironment,
  type ClientLifecycle,
  observeNetworkReturn,
} from "./environment.ts";
import {
  type FailureValue,
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { createState, type StateFactory } from "./state.ts";
import {
  admittedIntent,
  advanceIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "./publish-intent.ts";

export interface TerminalMeta {
  title?: string;
  foreground?: string | null;
  role?: string;
  status?: "running" | "exited";
  exited?: number | null;
  connected?: boolean;
}
type TerminalMessage =
  | { t: "ping" }
  | { t: "pong" }
  | { t: "gone" }
  | (
    & { ch: number }
    & (
      | (
        & { t: "snapshot"; checkpoint: string; cols: number; rows: number }
        & TerminalMeta
      )
      | { t: "resized"; cols: number; rows: number }
      | ({ t: "meta" } & TerminalMeta)
      | { t: "exited"; exitCode: number | null }
      | { t: "error" }
      | { t: "detached"; reason: string }
    )
  );

export interface TerminalSink {
  reset(cols: number, rows: number, checkpoint: Uint8Array): void;
  /** A live size change retains both screens and local scrollback. */
  resize(cols: number, rows: number): void;
  write(bytes: Uint8Array): void;
  meta(change: TerminalMeta): void;
}
export interface TerminalAttachment {
  readonly retained: boolean;
  input(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Explicit tab selection retries a channel left disconnected by lag. */
  reconnect(): void;
  close(): void;
}
export interface TerminalClock {
  now(): number;
  schedule(run: () => void, ms: number): () => void;
}

export const TERMINAL_PROBE_MS = 5_000;

/** Network hints only probe an interested, visible, open mux once at a time. */
export function shouldProbeTerminalMux(input: {
  stopped: boolean;
  socketOpen: boolean;
  hasActiveChannel: boolean;
  probePending: boolean;
  hidden: boolean;
}): boolean {
  return !input.stopped && input.socketOpen && input.hasActiveChannel &&
    !input.probePending && !input.hidden;
}

interface Channel {
  owner: string | SignInTerminal;
  terminal: string;
  sink: TerminalSink;
  wire?: Wire;
  connectionRevision: number;
  ready: boolean;
  blocked: boolean;
  lastLag?: number;
  size?: { cols: number; rows: number };
}
interface Wire {
  readonly channel: Channel;
  readonly socket: WebSocket;
  readonly number: number;
}
export type TerminalSocketEvent =
  | { kind: "refresh"; session?: string }
  | {
    kind: "connection";
    session: string;
    terminal: string;
    connected: boolean;
  };

/** One lazy terminal transport per sidecar, shared by its session owners. */
export class TerminalSocket {
  #socket?: WebSocket;
  #channels = new Set<Channel>();
  #wire = new Map<number, Wire>();
  #listeners = new Set<(event: TerminalSocketEvent) => void>();
  #next = 1;
  #attempt = 0;
  #retry?: () => void;
  #idle?: () => void;
  #liveness?: () => void;
  #handshake?: () => void;
  #probe?: () => void;
  #lastFrame = 0;
  #stopped = false;
  #clock: TerminalClock;
  #lifecycle: ClientLifecycle;
  #releaseRecovery?: () => void;
  #releaseNetworkReturn: () => void;
  #releaseVisibility: () => void;
  constructor(
    private conn:
      & Pick<SidecarConnection, "base" | "options">
      & Partial<Pick<SidecarConnection, "onRecovered">>,
    clock?: TerminalClock,
  ) {
    this.#clock = clock ?? {
      now: () => Date.now(),
      schedule: (run, ms) => {
        const timer = globalThis.setTimeout(run, ms);
        return () => globalThis.clearTimeout(timer);
      },
    };
    this.#lifecycle = conn.options.environment?.lifecycle ??
      browserEnvironment().lifecycle;
    this.#releaseNetworkReturn = observeNetworkReturn(
      this.#lifecycle,
      () => this.#onNetworkReturn(),
    );
    const suspendProbe = () => {
      if (this.#lifecycle.visibility() === "hidden") this.#clearProbe();
    };
    this.#releaseVisibility = this.#lifecycle.onVisibilityChange(suspendProbe);
    this.#releaseRecovery = conn.onRecovered?.(() => this.#onNetworkReturn());
  }
  subscribe(listener: (event: TerminalSocketEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #emit(event: TerminalSocketEvent, current = () => true): void {
    for (const listener of this.#listeners) {
      if (!current()) return;
      listener(event);
    }
  }
  #connected(channel: Channel, connected: boolean): void {
    const revision = ++channel.connectionRevision;
    channel.sink.meta({ connected });
    if (typeof channel.owner !== "string") return;
    this.#emit({
      kind: "connection",
      session: channel.owner,
      terminal: channel.terminal,
      connected,
    }, () => channel.connectionRevision === revision);
  }
  attach(
    owner: string | SignInTerminal,
    terminal: string,
    sink: TerminalSink,
  ): TerminalAttachment {
    if (this.#stopped) throw new Error("Terminal socket is stopped");
    const channel: Channel = {
      owner,
      terminal,
      sink,
      ready: false,
      blocked: false,
      connectionRevision: 0,
    };
    this.#channels.add(channel);
    this.#wake();
    this.#connected(channel, false);
    if (this.#socket?.readyState === WebSocket.OPEN) this.#bind(channel);
    else this.#connect();
    const channels = this.#channels;
    return {
      get retained() {
        return channels.has(channel);
      },
      input: (bytes) => {
        const wire = channel.wire;
        if (!channel.ready || !wire || !this.#owns(wire)) return;
        // The mux's 64 KiB limit includes the four-byte prefix, not just input.
        for (let at = 0; at < bytes.length; at += 65532) {
          const chunk = bytes.subarray(at, at + 65532);
          const frame = new Uint8Array(4 + chunk.length);
          if (!this.#owns(wire)) return;
          new DataView(frame.buffer).setUint32(0, wire.number, false);
          frame.set(chunk, 4);
          wire.socket.send(frame);
        }
      },
      resize: (cols, rows) => {
        if (
          !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 ||
          rows < 1 || cols > 65535 || rows > 65535
        ) {
          throw new RangeError("Expected terminal size in cells");
        }
        channel.size = { cols, rows };
        if (channel.ready && channel.wire && this.#owns(channel.wire)) {
          this.#send({ t: "resize", ch: channel.wire.number, cols, rows });
        }
      },
      reconnect: () => {
        if (!this.#channels.has(channel) || channel.wire) return;
        channel.blocked = false;
        channel.lastLag = undefined;
        this.#wake();
        if (this.#socket?.readyState === WebSocket.OPEN) this.#bind(channel);
        else this.#connect();
      },
      close: () => this.#drop(channel),
    };
  }
  #send(message: object): void {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(JSON.stringify(message));
    }
  }
  #onNetworkReturn(): void {
    const hasActiveChannel = [...this.#channels].some((c) => !c.blocked);
    if (this.#stopped || !hasActiveChannel) return;
    if (!this.#socket) {
      this.#retry?.();
      this.#retry = undefined;
      // Reuse retained attachments, including recovery before a retry is due.
      this.#connect();
      return;
    }
    const socket = this.#socket;
    if (
      !shouldProbeTerminalMux({
        stopped: this.#stopped,
        socketOpen: socket.readyState === WebSocket.OPEN,
        hasActiveChannel,
        probePending: this.#probe !== undefined,
        hidden: this.#lifecycle.visibility() === "hidden",
      })
    ) return;
    const current = () => this.#socket === socket && !this.#stopped;
    // Own the deadline before sending, so even a synchronous reply can clear it.
    // Control recovery joins an open mux; only a failed probe may retire it.
    const probe = this.#clock.schedule(() => {
      if (this.#probe !== probe) return;
      this.#probe = undefined;
      if (current() && this.#lifecycle.visibility() !== "hidden") this.#lost();
    }, TERMINAL_PROBE_MS);
    this.#probe = probe;
    try {
      this.#send({ t: "ping" });
    } catch {
      if (current()) this.#lost();
    }
  }
  #clearProbe(): void {
    this.#probe?.();
    this.#probe = undefined;
  }
  #wake(): void {
    // An idle transport has no liveness lease. Reacquisition starts its own
    // deadline; time spent with no interested channels is not a missed frame.
    if (this.#idle !== undefined) this.#lastFrame = this.#clock.now();
    this.#idle?.();
    this.#idle = undefined;
  }
  #bind(channel: Channel): void {
    const socket = this.#socket;
    if (
      this.#stopped || !this.#channels.has(channel) || channel.wire ||
      channel.blocked || socket?.readyState !== WebSocket.OPEN
    ) return;
    const wire: Wire = { channel, socket, number: this.#next++ };
    channel.wire = wire;
    channel.ready = false;
    this.#wire.set(wire.number, wire);
    this.#send({
      t: "attach",
      ch: wire.number,
      ...(typeof channel.owner === "string" ? { session: channel.owner } : {
        signIn: {
          instance: channel.owner.instance,
          token: channel.owner.token,
        },
      }),
      terminal: channel.terminal,
    });
    this.#watch();
  }
  #refreshChannel(channel: Channel): void {
    if (typeof channel.owner === "string") {
      this.#emit({ kind: "refresh", session: channel.owner });
    }
  }
  #owns(wire: Wire): boolean {
    return !this.#stopped && this.#socket === wire.socket &&
      this.#channels.has(wire.channel) && wire.channel.wire === wire &&
      this.#wire.get(wire.number) === wire;
  }
  #unbind(channel: Channel, notify = true): void {
    const wire = channel.wire;
    channel.wire = undefined;
    channel.ready = false;
    if (wire) {
      this.#wire.delete(wire.number);
      if (this.#socket === wire.socket) {
        this.#send({ t: "detach", ch: wire.number });
      }
    }
    if (notify) this.#connected(channel, false);
  }
  #drop(channel: Channel, notify = true): void {
    if (!this.#channels.delete(channel)) return;
    this.#unbind(channel, notify);
    this.#idleIfEmpty();
  }
  #idleIfEmpty(): void {
    if ([...this.#channels].some((c) => !c.blocked)) return;
    this.#clearProbe();
    this.#liveness?.();
    this.#liveness = undefined;
    this.#retry?.();
    this.#retry = undefined;
    if (this.#idle === undefined) {
      this.#idle = this.#clock.schedule(() => {
        this.#idle = undefined;
        this.#retire();
      }, 60_000);
    }
  }
  #retire(): void {
    this.#clearProbe();
    this.#handshake?.();
    this.#handshake = undefined;
    this.#liveness?.();
    this.#liveness = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket) {
      socket.onopen =
        socket.onmessage =
        socket.onclose =
        socket.onerror =
          null;
      socket.close();
    }
    this.#wire.clear();
    // Revoke the complete old transport before callbacks can reacquire one.
    const retired = [...this.#channels].map((channel) => {
      channel.wire = undefined;
      channel.ready = false;
      return { channel, revision: channel.connectionRevision };
    });
    for (const { channel, revision } of retired) {
      if (channel.connectionRevision === revision) {
        this.#connected(channel, false);
      }
    }
  }
  #lost(): void {
    this.#retire();
    if (
      this.#stopped || this.#socket ||
      ![...this.#channels].some((c) => !c.blocked)
    ) return;
    this.#retry = this.#clock.schedule(() => {
      this.#retry = undefined;
      this.#connect();
    }, Math.min(1000 * 2 ** Math.min(this.#attempt++, 4), 10_000));
  }
  #watch(): void {
    this.#liveness?.();
    this.#liveness = undefined;
    if (
      this.#socket?.readyState !== WebSocket.OPEN ||
      ![...this.#channels].some((c) => !c.blocked)
    ) return;
    this.#liveness = this.#clock.schedule(() => {
      this.#liveness = undefined;
      this.#lost();
    }, Math.max(0, 45_000 - (this.#clock.now() - this.#lastFrame)));
  }
  #connect(): void {
    if (this.#stopped || this.#socket || this.#retry !== undefined) return;
    const url = new URL("terminal", this.conn.base);
    url.protocol =
      globalThis.location?.protocol === "https:" || url.protocol === "https:"
        ? "wss:"
        : "ws:";
    let socket: WebSocket;
    try {
      socket = this.#socket = this.conn.options.socket?.(url) ??
        new WebSocket(url);
    } catch {
      this.#lost();
      return;
    }
    const current = () => this.#socket === socket && !this.#stopped;
    // A silent opening socket owns the same 45-second progress deadline as an
    // established transport, and expires through the same retirement path.
    this.#handshake = this.#clock.schedule(() => {
      this.#handshake = undefined;
      if (current()) this.#lost();
    }, 45_000);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      if (!current()) return;
      this.#handshake?.();
      this.#handshake = undefined;
      this.#lastFrame = this.#clock.now();
      this.#next = 1;
      for (const channel of this.#channels) {
        if (!channel.blocked) this.#bind(channel);
      }
      this.#emit({ kind: "refresh" });
    };
    socket.onmessage = ({ data }) => {
      if (!current()) return;
      this.#clearProbe();
      this.#lastFrame = this.#clock.now();
      this.#watch();
      this.#message(data);
    };
    socket.onclose = socket.onerror = () => {
      if (current()) this.#lost();
    };
  }
  #message(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < 4) return;
      const wire = this.#wire.get(new DataView(data).getUint32(0, false));
      if (wire && this.#owns(wire) && wire.channel.ready) {
        wire.channel.sink.write(new Uint8Array(data, 4));
      }
      return;
    }
    if (typeof data !== "string") return;
    const message = parseJson<TerminalMessage>(data);
    if (message.t === "ping") {
      this.#send({ t: "pong" });
      return;
    }
    if (message.t === "pong") return;
    if (message.t === "gone") {
      for (const channel of [...this.#channels]) this.#drop(channel);
      this.#emit({ kind: "refresh" });
      return;
    }
    const wire = this.#wire.get(message.ch);
    if (!wire || !this.#owns(wire)) return;
    const channel = wire.channel;
    switch (message.t) {
      case "snapshot": {
        // P2 sends checkpoint_base64 as the JSON checkpoint string.
        const raw = atob(message.checkpoint);
        const checkpoint = Uint8Array.from(raw, (c) => c.charCodeAt(0));
        channel.sink.reset(message.cols, message.rows, checkpoint);
        if (!this.#owns(wire)) return;
        channel.ready = true;
        if (channel.size) {
          this.#send({ t: "resize", ch: wire.number, ...channel.size });
        }
        this.#attempt = 0;
        this.#connected(channel, true);
        if (!this.#owns(wire)) return;
        channel.sink.meta({
          title: message.title,
          foreground: message.foreground,
          status: message.status,
        });
        break;
      }
      case "resized":
        if (channel.ready) channel.sink.resize(message.cols, message.rows);
        break;
      case "meta": {
        const { t: _t, ch: _ch, ...change } = message;
        channel.sink.meta(change);
        break;
      }
      case "exited":
        channel.sink.meta({ exited: message.exitCode, status: "exited" });
        this.#drop(channel);
        this.#refreshChannel(channel);
        break;
      case "error":
        this.#connected(channel, false);
        this.#drop(channel, false);
        this.#refreshChannel(channel);
        break;
      case "detached": {
        if (message.reason === "terminated") {
          this.#connected(channel, false);
          this.#drop(channel, false);
          this.#refreshChannel(channel);
          break;
        }
        this.#unbind(channel);
        if (this.#channels.has(channel) && !channel.wire) {
          const now = this.#clock.now();
          if (channel.lastLag !== undefined && now - channel.lastLag < 10_000) {
            channel.blocked = true;
            this.#idleIfEmpty();
          } else {
            channel.lastLag = now;
            this.#bind(channel);
          }
        }
        break;
      }
    }
  }
  stop(): void {
    this.#stopped = true;
    this.#releaseRecovery?.();
    this.#releaseNetworkReturn();
    this.#releaseVisibility();
    this.#retry?.();
    this.#idle?.();
    this.#retire();
    this.#channels.clear();
    this.#listeners.clear();
  }
}

export interface SessionTerminalsState {
  readonly list: readonly TerminalInfo[];
  selected?: string;
  retained: string[];
  disconnected: string[];
  creating?: TerminalTarget;
  closing: readonly string[];
  read: ReadState<readonly TerminalInfo[]> & { error?: FailureValue };
}

function liveInfo(info: TerminalInfo, change?: TerminalMeta): TerminalInfo {
  if (!change) return info;
  return {
    ...info,
    ...(change.title !== undefined ? { title: change.title } : {}),
    ...(change.foreground !== undefined
      ? { foreground: change.foreground }
      : {}),
    ...(change.status !== undefined ? { status: change.status } : {}),
    ...(change.exited !== undefined ? { exitCode: change.exited } : {}),
  };
}

type TerminalWitness = { created: TerminalInfo } | { closedAt?: number };
type TerminalMutation =
  | { kind: "create"; target: TerminalTarget; cols: number; rows: number }
  | { kind: "close"; id: string; startedAt?: number };
type TerminalFlight = HeldIntent<TerminalMutation> & {
  done?: PromiseWithResolvers<TerminalInfo | undefined>;
  selection: number;
  published?: () => void;
  started?: true;
};

function decodeTerminalMutation(value: unknown): TerminalMutation {
  const mutation = value as TerminalMutation;
  if (
    mutation?.kind === "create" &&
    (mutation.target === "host" || mutation.target === "container") &&
    Number.isInteger(mutation.cols) && Number.isInteger(mutation.rows)
  ) return mutation;
  if (
    mutation?.kind === "close" && typeof mutation.id === "string" &&
    (mutation.startedAt === undefined || Number.isFinite(mutation.startedAt))
  ) return mutation;
  throw new Error("Invalid saved terminal intent");
}

export function terminalIntentCustody(
  connection: SidecarConnection,
  sessionID: string,
): ReturnType<typeof intentWriteThrough<TerminalMutation>> | undefined {
  if (!connection.requests || typeof document === "undefined") return;
  return intentWriteThrough({
    scope: [connection.base.href, "terminal", sessionID],
    clientID: connection.requests.clientID,
    principal: connection.principal,
    decode: decodeTerminalMutation,
    check: connection.requests,
    identify: ({ kind }) => ({ method: `terminal.${kind}`, sessionID }),
  });
}

/** Preserve receipts that arrived after a list was requested, not future reads. */
function applyWitnesses(
  list: readonly TerminalInfo[],
  witnesses: ReadonlyMap<string, TerminalWitness>,
): readonly TerminalInfo[] {
  for (const [id, witness] of witnesses) {
    const index = list.findIndex((row) => row.id === id);
    if ("created" in witness) {
      if (index < 0) list = [...list, witness.created];
      else if (list[index].startedAt < witness.created.startedAt) {
        list = list.with(index, witness.created);
      }
    } else if (
      index >= 0 &&
      (witness.closedAt === undefined ||
        list[index].startedAt === witness.closedAt)
    ) list = list.filter((row) => row.id !== id);
  }
  return list;
}

/** Session-owned list and four renderer leases; disposal leaves shells running. */
export class SessionTerminals {
  #current: Omit<SessionTerminalsState, "list"> = {
    retained: [],
    disconnected: [],
    closing: [],
    read: { tag: "loading" },
  };
  #store;
  #alive = true;
  #read?: AbortController;
  #readChanges = new Map<string, TerminalMeta>();
  #readWitnesses = new Map<string, TerminalWitness>();
  #selection = 0;
  #choices = new Map<string, IntentFlight<TerminalFlight>>();
  #show = 0;
  #unlisten: () => void;
  #retained = new Map<
    string,
    { sink: TerminalSink; attachment: TerminalAttachment }
  >();
  constructor(
    private socket: TerminalSocket,
    private conn: Pick<SidecarConnection, "rpc">,
    readonly sessionID: string,
    factory: StateFactory = createState,
    private operations?: { target: FailureTarget; report: OperationReportPort },
    private custody?: ReturnType<typeof terminalIntentCustody>,
  ) {
    this.#store = factory({ revision: 0 });
    this.#unlisten = socket.subscribe((event) => {
      if (event.session !== undefined && event.session !== sessionID) return;
      if (event.kind === "refresh") void this.refresh();
      else {
        this.#update((state) => {
          state.disconnected = state.disconnected.filter((id) =>
            id !== event.terminal
          );
          if (!event.connected) state.disconnected.push(event.terminal);
        });
      }
    });
  }
  get state(): SessionTerminalsState {
    void this.#store.state.revision;
    return { ...this.#current, list: this.#current.read.value ?? [] };
  }
  subscribe(listener: (state: SessionTerminalsState) => void): () => void {
    return this.#store.subscribe(() => listener(this.state));
  }
  #update(change: (state: Omit<SessionTerminalsState, "list">) => void): void {
    this.#current = { ...this.#current };
    change(this.#current);
    this.#store.update((state) => {
      state.revision++;
    });
  }
  async refresh(): Promise<void> {
    if (!this.#alive) return;
    this.#read?.abort();
    const read = this.#read = new AbortController();
    const current = () =>
      this.#alive && this.#read === read && !read.signal.aborted;
    const changes = this.#readChanges = new Map();
    const witnesses = this.#readWitnesses = new Map();
    this.#update((state) => {
      state.read = { tag: "loading", value: state.read.value };
    });
    try {
      if (!current()) return;
      const acquired = await this.conn.rpc.call("terminal.list", {
        sessionID: this.sessionID,
      }, read.signal);
      if (!current()) return;
      const list = applyWitnesses(acquired, witnesses);
      const ids = new Set(list.map((item) => item.id));
      for (const [id, lease] of [...this.#retained]) {
        if (!current()) return;
        if (
          this.#retained.get(id) === lease &&
          (!ids.has(id) || !lease.attachment.retained)
        ) this.#release(id);
      }
      if (!current()) return;
      this.#update((state) => {
        state.read = {
          tag: list.length ? "ready" : "empty",
          value: list.map((info) => liveInfo(info, changes.get(info.id))),
        };
        state.disconnected = state.disconnected.filter((id) => ids.has(id));
        if (!state.selected || !ids.has(state.selected)) {
          state.selected = list[0]?.id;
        }
      });
    } catch (cause) {
      if (this.#alive && this.#read === read) {
        this.operations?.report(operationFailure(cause, {
          facts: {
            actionLabel: "Loading terminals",
            target: this.operations.target,
          },
        }));
        this.#update((state) => {
          const retry = () => {
            const verdict = this.#current.read;
            return verdict.tag === "failed" &&
                verdict.cause.action?.run === retry
              ? this.refresh()
              : Promise.resolve();
          };
          state.read = {
            tag: "failed",
            value: state.read.value,
            error: failureValue(cause),
            cause: {
              kind: "info",
              text: "Terminals unavailable",
              action: {
                label: "Retry",
                description: "Retry loading terminals for this session",
                run: retry,
              },
            },
          };
        });
      }
    } finally {
      if (this.#alive && this.#read === read) {
        this.#read = undefined;
        this.#readChanges.clear();
        this.#readWitnesses.clear();
      }
    }
  }
  create(
    cols: number,
    rows: number,
    target: TerminalTarget = "host",
  ): Promise<TerminalInfo> {
    return this.#choose("create", {
      kind: "create",
      target,
      cols,
      rows,
    }) as Promise<TerminalInfo>;
  }
  close(id: string, published?: () => void): Promise<void> {
    const startedAt = this.#current.read.value?.find((item) => item.id === id)
      ?.startedAt;
    return this.#choose(
      `close:${id}`,
      { kind: "close", id, startedAt },
      published,
    )
      .then(() => {});
  }
  recover(): boolean {
    if (this.#choices.size) return true;
    if (!this.custody) return false;
    try {
      return this.custody.restore((key, pair) => {
        if (!this.#alive || this.#choices.has(key)) return false;
        this.#choices.set(key, {
          flight: { ...pair.flight, selection: this.#selection },
          queued: pair.queued && { ...pair.queued, selection: this.#selection },
        });
        return true;
      }, () => {
        if (!this.#alive) return;
        try {
          this.#remember();
        } catch (cause) {
          this.#reportChoice(cause);
        }
        this.#publishChoices();
        this.#pump();
      });
    } catch (cause) {
      this.#reportChoice(cause);
      // An unreadable saved intent is not a license to run a new create.
      return true;
    }
  }
  #reportChoice(cause: unknown, label = "Restoring terminals"): void {
    if (!this.operations) return;
    this.operations.report(operationFailure(cause, {
      facts: { actionLabel: label, target: this.operations.target },
    }));
  }
  #remember(): void {
    this.custody?.save(this.#choices);
  }
  #publishChoices(): void {
    this.#update((state) => {
      const values = [...this.#choices.values()].map(({ flight, queued }) =>
        (queued ?? flight).value
      );
      state.creating = values.find((value) => value.kind === "create")?.target;
      state.closing = values.flatMap((value) =>
        value.kind === "close" ? [value.id] : []
      );
    });
  }
  #choose(key: string, value: TerminalMutation, published?: () => void) {
    if (!this.#alive) {
      return Promise.reject(new Error("Session terminals are disposed"));
    }
    const prior = this.#choices.get(key);
    const current = prior?.queued ?? prior?.flight;
    if (current && JSON.stringify(current.value) === JSON.stringify(value)) {
      return (current.done ??= Promise.withResolvers()).promise;
    }
    const done = Promise.withResolvers<TerminalInfo | undefined>();
    const selection = value.kind === "create"
      ? ++this.#selection
      : this.#selection;
    try {
      publishIntent(this.#choices, [[key, {
        value,
        selection,
        done,
        published,
        intent: this.custody
          ? this.conn.rpc.intent()
          : { clientID: "terminal", key: randomID() },
      }]], {
        admit: (_key, choice) => choice,
        remember: () => this.#remember(),
        publish: () => this.#publishChoices(),
        pump: () => this.#pump(),
      });
      if (current && prior?.flight !== current) {
        current.done?.resolve(undefined);
      }
    } catch (cause) {
      if (prior) {
        this.#choices.set(key, {
          flight: prior.flight,
          queued: prior.flight === current ? undefined : current,
        });
      } else this.#choices.delete(key);
      done.reject(cause);
    }
    return done.promise;
  }
  #pump(): void {
    for (const [key, pair] of this.#choices) {
      if (pair.flight.started) continue;
      pair.flight.started = true;
      queueMicrotask(() => void this.#sendChoice(key, pair));
    }
  }
  async #sendChoice(
    key: string,
    pair: IntentFlight<TerminalFlight>,
  ): Promise<void> {
    if (!this.#alive || this.#choices.get(key) !== pair) return;
    const flight = pair.flight;
    const choice = this.custody
      ? admittedIntent(flight, () => this.#remember())
      : undefined;
    try {
      const result = flight.value.kind === "create"
        ? await this.#create(flight.value, flight.selection, choice)
        : await this.#close(flight.value, flight.published, choice);
      flight.done?.resolve(result);
    } catch (cause) {
      if (flight.done) flight.done.reject(cause);
      else {this.#reportChoice(
          cause,
          flight.value.kind === "create"
            ? "Creating terminal"
            : "Closing terminal",
        );}
    } finally {
      this.#finishChoice(key, pair);
    }
  }
  #finishChoice(key: string, pair: IntentFlight<TerminalFlight>): void {
    if (
      !this.#alive ||
      !advanceIntent(this.#choices, key, pair, (_key, next) => next)
    ) return;
    try {
      this.#remember();
    } catch (cause) {
      this.#reportChoice(cause);
    }
    this.#publishChoices();
    this.#pump();
  }
  async #create(
    { cols, rows, target }: Extract<TerminalMutation, { kind: "create" }>,
    selection: number,
    choice?: import("./requests.ts").RequestOptions,
  ): Promise<TerminalInfo> {
    const info = await this.conn.rpc.call("terminal.create", {
      sessionID: this.sessionID,
      cols,
      rows,
      ...(target === "container" ? { target } : {}),
    }, choice);
    if (this.#alive) {
      const witness = { created: info };
      if (this.#read) this.#readWitnesses.set(info.id, witness);
      this.#update((state) => {
        const value = applyWitnesses(
          state.read.value ?? [],
          new Map([[info.id, witness]]),
        );
        state.read = { tag: "ready", value };
        const created = value.find((row) => row.id === info.id);
        if (
          selection === this.#selection && created?.startedAt === info.startedAt
        ) {
          state.selected = info.id;
        }
      });
    }
    return info;
  }
  async #close(
    { id, startedAt }: Extract<TerminalMutation, { kind: "close" }>,
    published?: () => void,
    choice?: import("./requests.ts").RequestOptions,
  ): Promise<undefined> {
    await this.conn.rpc.call("terminal.close", {
      sessionID: this.sessionID,
      terminalID: id,
    }, choice);
    if (this.#alive) this.#publishClose(id, startedAt);
    published?.();
    return undefined;
  }
  #publishClose(id: string, startedAt: number | undefined): void {
    const current = this.#current.read.value?.find((item) => item.id === id);
    // A daemon replacement can publish a new shell with the old ordinal.
    if (current && startedAt !== undefined && current.startedAt !== startedAt) {
      return;
    }
    if (this.#read) this.#readWitnesses.set(id, { closedAt: startedAt });
    this.#release(id, (state) => {
      const read = state.read;
      const value = read.value?.filter((item) => item.id !== id);
      if (value && read.tag !== "unsupported") {
        state.read = read.tag === "ready" || read.tag === "empty"
          ? { tag: value.length ? "ready" : "empty", value }
          : { ...read, value };
      }
      if (state.selected === id) state.selected = value?.[0]?.id;
    });
  }
  #release(
    id: string,
    update?: (state: Omit<SessionTerminalsState, "list">) => void,
  ): void {
    const lease = this.#retained.get(id);
    this.#retained.delete(id);
    lease?.attachment.close();
    this.#update((state) => {
      state.retained = [...this.#retained.keys()];
      state.disconnected = state.disconnected.filter((key) => key !== id);
      update?.(state);
    });
  }
  show(id: string, sink: TerminalSink): TerminalAttachment {
    if (!this.#alive) throw new Error("Session terminals are disposed");
    if (this.#current.selected !== id) this.#selection++;
    const show = ++this.#show;
    let lease = this.#retained.get(id);
    if (lease && (lease.sink !== sink || !lease.attachment.retained)) {
      this.#release(id);
      lease = undefined;
    }
    if (lease) {
      lease.attachment.reconnect();
    } else {
      while (this.#retained.size >= 4) {
        this.#release(this.#retained.keys().next().value!);
      }
      if (!this.#alive || show !== this.#show) {
        throw new Error("Terminal selection was retired");
      }
      lease = {
        sink,
        attachment: this.socket.attach(this.sessionID, id, {
          reset: (cols, rows, checkpoint) => sink.reset(cols, rows, checkpoint),
          resize: (cols, rows) => sink.resize(cols, rows),
          write: (bytes) => sink.write(bytes),
          meta: (change) => {
            if (!this.#alive) return;
            if (this.#read) {
              this.#readChanges.set(id, {
                ...this.#readChanges.get(id),
                ...change,
              });
            }
            this.#update((state) => {
              if (state.read.tag === "unsupported" || !state.read.value) return;
              state.read = {
                ...state.read,
                value: state.read.value.map((info) =>
                  info.id !== id ? info : liveInfo(info, change)
                ),
              };
            });
            sink.meta(change);
          },
        }),
      };
    }
    if (!this.#alive || show !== this.#show) {
      lease.attachment.close();
      return lease.attachment;
    }
    this.#retained.delete(id);
    this.#retained.set(id, lease);
    this.#update((state) => {
      state.selected = id;
      state.retained = [...this.#retained.keys()];
    });
    return lease.attachment;
  }
  dispose(): void {
    this.#alive = false;
    this.#read?.abort();
    this.#readChanges.clear();
    this.#readWitnesses.clear();
    this.#unlisten();
    for (const id of this.#retained.keys()) this.#release(id);
  }
}
