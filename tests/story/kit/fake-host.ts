// SPDX-License-Identifier: LGPL-3.0-only
/** One strict, scripted OTK host for client stories. It implements the two
 * boundaries `ConnectionOptions` accepts - the `socket` factory and the
 * `fetcher` - and speaks OTK's real HTTP and WebSocket frames. Every request
 * the client makes must be scripted; anything else is recorded as a violation
 * and fails the story. Replies can be held behind a gate, failed, delivered
 * again (stale) or released out of order; the socket can be dropped and the
 * next connection held on demand. */
import {
  type CapabilityName,
  type ClientFrame,
  type ClientRequestPolicy,
  type HarnessRoster,
  PROTOCOL_VERSION,
  type PublicFailure,
  type RequestEvent,
  type RequestRef,
  type ServerFrame,
  type TaskProjectionReceipt,
  type TranscriptPosition,
} from "@otk/protocol";
import { fixtureMessagePolicy } from "../../support/message-pages.ts";
import { fixtureRequestPolicy } from "../../support/request-wire.ts";
import { Gate } from "./gate.ts";

export type CallTransport = "ws" | "http";
export type CallStatus =
  | "pending"
  | "held"
  | "replied"
  | "rejected"
  | "abandoned"
  | "aborted"
  | "unscripted";
export type HostReply =
  /** Task writes also carry the task facts their receipt proves. */
  | { result: unknown; taskProjection?: TaskProjectionReceipt }
  | { error: PublicFailure }
  | { rejected: PublicFailure };

/** One request the client made, in arrival order. */
export interface HostCall {
  readonly order: number;
  readonly transport: CallTransport;
  readonly method: string;
  readonly params: unknown;
  readonly ref?: RequestRef;
  /** The socket (connection number) a WebSocket request arrived on. */
  readonly socket?: number;
  status: CallStatus;
  /** The reply once decided; delivery may still be pending. */
  reply?: HostReply;
  /** How many times the result reached the client (more than 1 = stale). */
  deliveries: number;
}

export type SubscriptionState = "open" | "active" | "closed";
export interface HostSubscription {
  readonly order: number;
  readonly sessionID: string;
  readonly from?: TranscriptPosition;
  readonly socket: number;
  state: SubscriptionState;
}

/** What the host sent, in order: lets a story observe delivery order. */
export interface HostDelivery {
  readonly order: number;
  readonly socket?: number;
  readonly frame: ServerFrame | RequestEvent;
  /** The call a request event answers. */
  readonly call?: number;
}

export interface HostConnection {
  readonly id: number;
  readonly url: string;
  state: "connecting" | "open" | "closed";
  hello?: Extract<ClientFrame, { t: "hello" }>;
  welcomed: boolean;
}

export interface CallScript {
  /** Only calls whose params satisfy this match the script. */
  match?(params: unknown): boolean;
  /** The reply; a function sees the call, and may answer it later. */
  reply?: HostReply | ((call: HostCall) => HostReply | Promise<HostReply>);
  /** Hold the result until the gate is released (its value, when given,
   * replaces `reply`), failed (an error result) or closed (never answered). */
  hold?: Gate<HostReply | void>;
  /** How many calls the script answers; unlimited by default. */
  times?: number;
}

export interface FakeHostOptions {
  /** The client's base URL; the API lives under `<base>/api/`. */
  base?: string;
  /** The host's clock for request timestamps (use the manual environment). */
  now?: () => number;
  capabilities?: readonly CapabilityName[];
  policy?: ClientRequestPolicy;
  principal?: string;
  /** The harness instances it announces; one connected instance by default. */
  roster?: HarnessRoster;
  /** The OTK build it serves; `startServer` can replace it. */
  build?: string;
  /** Whether it asks for a sign-in; it does not by default. */
  authType?: "none" | "password";
  /** Announce that it confirms every view, as the real server does. The story
   * then pushes `view.ready` itself, to decide when a view is confirmed. */
  viewAcknowledgements?: true;
}

/** Client frames that are transport housekeeping, not requests. */
const housekeeping = new Set<ClientFrame["t"]>([
  "pong",
  "view",
  "view.settled",
  "index.applied",
  "inbox.applied",
  "resnapshot",
  "request.received",
  "request.release",
  "transcript.paint-failed",
]);

/** The OPEN/CLOSED values of the WebSocket readyState contract. */
const OPEN = 1, CLOSED = 3;

interface Script extends CallScript {
  method: string;
  used: number;
}

interface FakeSocket {
  readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(): void;
}

export const hostFailure = (code = "story-failure"): PublicFailure => ({
  code,
  retry: "new-intent",
  diagnosticID: `story-${code}`,
});

export class FakeHost {
  readonly base: string;
  readonly api: URL;
  readonly calls: HostCall[] = [];
  readonly subscriptions: HostSubscription[] = [];
  readonly deliveries: HostDelivery[] = [];
  readonly connections: HostConnection[] = [];
  /** Every client frame, in order, with its connection number. */
  readonly frames: { socket: number; frame: ClientFrame }[] = [];
  /** Unscripted or malformed client traffic; any entry fails the story. */
  get violations(): readonly string[] {
    return this.#violations;
  }
  /** Resolves with the first violation, so a waiting step can end. */
  get violated(): Promise<string> {
    return this.#violated.promise;
  }
  /** The latest revisions the client reported as applied. */
  readonly accepted: {
    index?: { epoch: number; rev: number };
    inboxCredit?: number;
  } = {};
  readonly window: { id: string; expiresAt: number };
  /** Health checks the client made, answered or not. */
  healthChecks = 0;

  #frameListeners = new Set<(socket: number, frame: ClientFrame) => void>();
  #violations: string[] = [];
  #violated = Promise.withResolvers<string>();
  #order = 0;
  #scripts: Script[] = [];
  #builtins: Script[] = [];
  #allowed = new Set<string>();
  #sockets = new Map<number, FakeSocket>();
  #connectGate?: Gate;
  #instance = 1;
  #build: string;
  #down = false;
  #signedIn = true;
  #lost: string[] = [];
  #results = new Map<number, Promise<HostReply | undefined>>();
  readonly #now: () => number;
  readonly #options: FakeHostOptions;

  constructor(options: FakeHostOptions = {}) {
    this.#options = options;
    this.base = options.base ?? "http://story.test";
    this.api = new URL(this.base + "/api/");
    this.#now = options.now ?? Date.now;
    this.#build = options.build ?? "story";
    this.window = {
      id: crypto.randomUUID(),
      expiresAt: this.#now() + 86_400_000,
    };
    // The handshake: OTK's HTTP session read precedes every socket.
    this.#builtins.push({
      method: "session",
      used: 0,
      reply: () => ({ result: this.sessionStatus() }),
    });
  }

  /** Spread into `ConnectionOptions`: `{ ...host.boundaries() }`. */
  boundaries(): {
    socket: (url: URL) => WebSocket;
    fetcher: typeof fetch;
  } {
    return { socket: this.socket, fetcher: this.fetcher };
  }

  // ---- scripting -------------------------------------------------------

  /** Script replies for `method` (a WebSocket RPC method or an HTTP path). */
  on(method: string, script: CallScript): this {
    this.#scripts.push({ ...script, method, used: 0 });
    return this;
  }
  /** Answer the calls to `method` that no `on` or `hold` script takes, so a
   * scripted server can stand behind the exceptions a story makes. */
  otherwise(method: string, script: CallScript): this {
    this.#builtins.push({ ...script, method, used: 0 });
    return this;
  }
  /** Hold `method`'s results behind a new gate and return it. */
  hold(method: string, script: Omit<CallScript, "hold"> = {}): Gate<
    HostReply | void
  > {
    const gate = new Gate<HostReply | void>(method);
    this.on(method, { ...script, hold: gate });
    return gate;
  }
  /** Accept subscriptions to these sessions. */
  allowSubscriptions(...sessionIDs: string[]): this {
    for (const id of sessionIDs) this.#allowed.add(id);
    return this;
  }
  /** Hold the next socket's open until the returned gate is released. */
  holdNextConnection(): Gate {
    return this.#connectGate = new Gate("connection");
  }
  /** The next welcome names a new server instance (a server restart). */
  replaceInstance(): void {
    this.#instance++;
  }

  /** The server is gone: its sockets drop and nothing answers. */
  stopServer(): void {
    this.#down = true;
    for (const connection of [...this.connections]) {
      if (connection.state !== "closed") this.#lose(connection.id);
    }
  }
  /** A new server process answers, with another build after an upgrade. */
  startServer(build = this.#build): void {
    this.#down = false;
    this.#build = build;
    this.replaceInstance();
  }
  /** The browser's sign-in is accepted, or no longer accepted. */
  setSignedIn(signedIn: boolean): void {
    this.#signedIn = signedIn;
  }
  /** The next HTTP request to `path` gets no answer. */
  loseNext(path: string): void {
    this.#lost.push(path);
  }

  /** Hear every client frame once the host has handled it, so a real server
   * owner can stand behind the host. */
  observeFrames(
    listener: (socket: number, frame: ClientFrame) => void,
  ): () => void {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
  }

  // ---- driving ---------------------------------------------------------

  /** Send a server frame on the open socket. */
  push(frame: ServerFrame): void {
    const socket = this.#current();
    if (!socket) throw new Error(`host has no open socket for ${frame.t}`);
    this.#send(socket, frame);
  }
  /** Publish a frame to a session's active subscription. */
  publish(sessionID: string, frame: ServerFrame): void {
    const id = this.#current();
    const live = this.subscriptions.find((sub) =>
      sub.sessionID === sessionID && sub.socket === id &&
      sub.state === "active"
    );
    if (!live || id === undefined) {
      throw new Error(`no active subscription to ${sessionID}`);
    }
    this.#send(id, frame);
  }
  /** Deliver a call's result again: a stale or duplicate reply. */
  redeliver(call: HostCall): void {
    if (!call.reply || call.transport !== "ws") {
      throw new Error(`call #${call.order} has no WebSocket reply to repeat`);
    }
    this.#deliver(call, true);
  }
  /** Drop the open socket as a network loss would. */
  disconnect(): void {
    const id = this.#current();
    if (id === undefined) throw new Error("host has no open socket to drop");
    this.#lose(id);
  }

  // ---- observing -------------------------------------------------------

  callsTo(method: string): HostCall[] {
    return this.calls.filter((call) => call.method === method);
  }
  pending(): HostCall[] {
    return this.calls.filter((call) =>
      call.status === "pending" || call.status === "held"
    );
  }
  openSubscriptions(): HostSubscription[] {
    return this.subscriptions.filter((sub) => sub.state !== "closed");
  }
  /** The connection number of the open, welcomed socket. */
  get connected(): number | undefined {
    const id = this.#current();
    return id !== undefined && this.connections[id - 1].welcomed
      ? id
      : undefined;
  }
  describe(): {
    pending: string[];
    subscriptions: string[];
    accepted: FakeHost["accepted"];
    violations: string[];
  } {
    return {
      pending: this.pending().map((call) =>
        `#${call.order} ${call.transport} ${call.method} ${
          JSON.stringify(call.params) ?? ""
        } key=${call.ref?.key ?? "-"} (${call.status})`
      ),
      subscriptions: this.openSubscriptions().map((sub) =>
        `${sub.sessionID} on socket ${sub.socket} (${sub.state})`
      ),
      accepted: { ...this.accepted },
      violations: [...this.violations],
    };
  }
  /** The first violation, if any. */
  violation(): string | undefined {
    return this.violations[0];
  }

  sessionStatus(): unknown {
    return {
      authenticated: this.#signedIn,
      setupRequired: false,
      authType: this.#options.authType ?? "none",
      principal: this.#options.principal ?? "story",
      requests: this.#requests(),
    };
  }
  welcome(): ServerFrame {
    const capabilities = [...(this.#options.capabilities ?? ["prompt"])];
    return {
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      transcriptResume: true,
      ...(this.#options.viewAcknowledgements
        ? { viewAcknowledgements: true }
        : {}),
      messages: fixtureMessagePolicy,
      requests: this.#requests(),
      sidecar: {
        version: "story",
        build: this.#build,
        instance: `story-${this.#instance}`,
        harness: { kind: "story", version: "1", url: "", capabilities },
      },
      roster: this.#options.roster ?? {
        default: "story",
        instances: [{
          id: "story",
          kind: "story",
          version: "1",
          label: "Story",
          status: "connected",
          capabilities,
        }],
      },
    };
  }

  // ---- the WebSocket boundary -----------------------------------------

  readonly socket = (url: URL): WebSocket => {
    const id = this.connections.length + 1;
    this.connections.push({
      id,
      url: url.href,
      state: "connecting",
      welcomed: false,
    });
    const socket: FakeSocket = {
      readyState: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (data) => this.#receive(id, data),
      close: () => this.#closed(id),
    };
    this.#sockets.set(id, socket);
    const gate = this.#connectGate;
    this.#connectGate = undefined;
    const down = this.#down;
    // The client attaches its handlers right after construction.
    const open = () => {
      if (this.connections[id - 1].state !== "connecting") return;
      if (down || this.#down) {
        this.#lose(id);
        return;
      }
      this.connections[id - 1].state = "open";
      socket.readyState = OPEN;
      socket.onopen?.(new Event("open"));
    };
    if (gate) gate.wait().then(open, () => this.#lose(id));
    else queueMicrotask(open);
    return socket as unknown as WebSocket;
  };

  #receive(id: number, data: string): void {
    let frame: ClientFrame;
    try {
      frame = JSON.parse(data);
    } catch {
      this.#violate(`socket ${id}: unparseable client frame`);
      return;
    }
    this.frames.push({ socket: id, frame });
    if (this.connections[id - 1].state !== "open") {
      this.#violate(`socket ${id}: ${frame.t} sent on a closed socket`);
      return;
    }
    this.#handle(id, frame);
    for (const listener of [...this.#frameListeners]) listener(id, frame);
  }

  #handle(id: number, frame: ClientFrame): void {
    switch (frame.t) {
      case "hello":
        this.connections[id - 1].hello = frame;
        this.connections[id - 1].welcomed = true;
        this.#send(id, this.welcome());
        return;
      case "request":
        this.#call("ws", frame.method, frame.params, frame.ref, id);
        return;
      case "request.resume":
        for (const item of frame.items) this.#resume(item.ref, item.after);
        return;
      case "subscribe":
        this.#subscribe(id, frame.sessionID, frame.from);
        return;
      case "unsubscribe":
        for (const sub of this.subscriptions) {
          if (
            sub.socket === id && sub.sessionID === frame.sessionID &&
            sub.state !== "closed"
          ) sub.state = "closed";
        }
        return;
      case "index.applied":
        this.accepted.index = { epoch: frame.epoch, rev: frame.rev };
        return;
      case "inbox.applied":
        this.accepted.inboxCredit = frame.credit;
        return;
      default:
        if (!housekeeping.has(frame.t)) {
          this.#violate(`socket ${id}: unscripted frame ${frame.t}`);
        }
    }
  }

  #subscribe(id: number, sessionID: string, from?: TranscriptPosition): void {
    const sub: HostSubscription = {
      order: ++this.#order,
      sessionID,
      from,
      socket: id,
      state: "open",
    };
    this.subscriptions.push(sub);
    if (this.#allowed.has(sessionID)) sub.state = "active";
    else this.#violate(`unscripted subscription to ${sessionID}`);
  }

  #violate(violation: string): void {
    this.#violations.push(violation);
    this.#violated.resolve(violation);
  }

  /** The network ends a connection the client still holds, and says so. */
  #lose(id: number): void {
    if (this.connections[id - 1].state === "closed") return;
    this.#closed(id);
    this.#sockets.get(id)!.onclose?.(new CloseEvent("close", { code: 1006 }));
  }

  #closed(id: number): void {
    const connection = this.connections[id - 1];
    if (connection.state === "closed") return;
    connection.state = "closed";
    this.#sockets.get(id)!.readyState = CLOSED;
    for (const sub of this.subscriptions) {
      if (sub.socket === id) sub.state = "closed";
    }
  }

  #current(): number | undefined {
    for (let i = this.connections.length; i > 0; i--) {
      if (this.connections[i - 1].state === "open") return i;
    }
    return undefined;
  }

  #send(id: number, frame: ServerFrame | RequestEvent, call?: number): void {
    const socket = this.#sockets.get(id)!;
    this.deliveries.push({ order: ++this.#order, socket: id, frame, call });
    socket.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  }

  // ---- calls -----------------------------------------------------------

  #script(method: string, params: unknown): Script | undefined {
    const fits = (script: Script) =>
      script.method === method &&
      script.used < (script.times ?? Infinity) &&
      (script.match?.(params) ?? true);
    return this.#scripts.find(fits) ?? this.#builtins.find(fits);
  }

  #call(
    transport: CallTransport,
    method: string,
    params: unknown,
    ref: RequestRef | undefined,
    socket?: number,
  ): HostCall {
    const call: HostCall = {
      order: ++this.#order,
      transport,
      method,
      params,
      ref,
      socket,
      status: "pending",
      deliveries: 0,
    };
    this.calls.push(call);
    const script = this.#script(method, params);
    if (!script || !ref) {
      call.status = "unscripted";
      this.#violate(
        `unscripted ${transport} call ${method} ${
          JSON.stringify(params) ?? ""
        }`,
      );
      return call;
    }
    script.used++;
    const decide = (
      value?: HostReply | void,
    ): HostReply | Promise<HostReply> =>
      value ??
        (typeof script.reply === "function"
          ? script.reply(call)
          : script.reply ?? { result: null });
    const decided = script.hold ? script.hold.wait().then(decide) : decide();
    const immediate = decided instanceof Promise ? undefined : decided;
    // A rejection replaces admission; everything else is admitted first.
    if (transport === "ws" && !(immediate && "rejected" in immediate)) {
      this.#send(socket!, this.#accepted(ref), call.order);
    }
    if (immediate) {
      call.reply = immediate;
      this.#results.set(call.order, Promise.resolve(call.reply));
      if (transport === "ws") this.#deliver(call);
      else call.status = statusOf(call.reply);
      return call;
    }
    call.status = "held";
    const result = Promise.resolve(decided).then(
      (reply) => reply,
      (cause) =>
        cause instanceof Error && cause.name === "GateClosed"
          ? undefined
          : { error: hostFailure("held-failure") },
    ).then((reply) => {
      if (!reply) {
        call.status = "abandoned";
        return undefined;
      }
      call.reply = reply;
      if (transport === "ws") this.#deliver(call);
      else call.status = statusOf(reply);
      return reply;
    });
    this.#results.set(call.order, result);
    return call;
  }

  #accepted(ref: RequestRef): RequestEvent {
    return {
      t: "request.accepted",
      ref,
      seq: 1,
      acceptedAt: this.#now(),
      retentionUntil: this.#now() + 86_400_000,
      replayed: false,
    };
  }

  #outcome(ref: RequestRef, reply: HostReply): RequestEvent {
    if ("rejected" in reply) {
      return { t: "request.rejected", ref, error: reply.rejected };
    }
    return {
      t: "request.result",
      ref,
      seq: 2,
      outcome: "error" in reply
        ? { ok: false, error: reply.error }
        : { ok: true, ...reply },
    };
  }

  /** Send a WebSocket call's result on the open socket, if there is one;
   * otherwise it waits for the client's `request.resume`. */
  #deliver(call: HostCall, again = false): void {
    const id = this.#current();
    if (id === undefined || !this.connections[id - 1].welcomed) return;
    if (!again && call.deliveries > 0) return;
    call.deliveries++;
    call.status = statusOf(call.reply!);
    this.#send(id, this.#outcome(call.ref!, call.reply!), call.order);
  }

  #resume(ref: RequestRef, after: number): void {
    const call = this.calls.find((item) =>
      item.transport === "ws" && sameRequest(item.ref, ref)
    );
    const id = this.#current()!;
    if (!call) {
      // Made while disconnected: the server asks for the request itself.
      this.#send(id, {
        t: "request.rejected",
        ref,
        error: {
          code: "request.input-required",
          retry: "same-intent",
          diagnosticID: "story-input-required",
        },
      });
      return;
    }
    if (after < 1) this.#send(id, this.#accepted(ref), call.order);
    if (call.reply) this.#deliver(call, call.deliveries > 0);
  }

  // ---- the HTTP boundary ----------------------------------------------

  readonly fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.href.startsWith(this.api.href)
      ? url.href.slice(this.api.href.length)
      : url.href;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body)
      : undefined;
    const lost = this.#lost.indexOf(path);
    if (lost >= 0) this.#lost.splice(lost, 1);
    if (path === "health") this.healthChecks++;
    if (this.#down || lost >= 0) throw new TypeError("Failed to fetch");
    // Health carries no request identity and needs no sign-in.
    if (path === "health") {
      return Response.json({
        ok: true,
        build: this.#build,
        protocol: PROTOCOL_VERSION,
      });
    }
    if (path === "request-events") return await this.#events(body, init);
    const header = headers.get("X-OTK-Request");
    const ref: RequestRef | undefined = body?.ref ??
      (header ? JSON.parse(header) : undefined);
    const call = this.#call("http", path, body?.input, ref);
    if (call.status === "unscripted") {
      throw new TypeError(`unscripted HTTP ${init?.method ?? "GET"} ${path}`);
    }
    if (call.reply && "rejected" in call.reply) {
      return Response.json(this.#outcome(ref!, call.reply), { status: 409 });
    }
    return Response.json(this.#accepted(ref!), { status: 202 });
  };

  async #events(
    body: { ref: RequestRef; after: number } | undefined,
    init?: RequestInit,
  ): Promise<Response> {
    const call = this.calls.find((item) =>
      item.transport === "http" && sameRequest(item.ref, body?.ref)
    );
    if (!call || !body) {
      this.#violate(`request-events for unknown request`);
      throw new TypeError("unknown request");
    }
    const { aborted, release } = watchAbort(init?.signal, () => {
      call.status = "aborted";
    });
    try {
      const reply = await Promise.race([
        this.#results.get(call.order)!,
        aborted,
      ]);
      // An abandoned reply never arrives; only the client's abort ends the read.
      if (!reply) return await aborted;
      call.deliveries++;
      return new Response(
        JSON.stringify(this.#outcome(body.ref, reply)) + "\n",
      );
    } finally {
      release();
    }
  }

  #requests() {
    return {
      window: this.window,
      policy: this.#options.policy ?? fixtureRequestPolicy,
      principal: this.#options.principal ?? "story",
    };
  }
}

/** The network a page sees when it uses several servers: each address reaches
 * its own host. */
export function network(
  ...hosts: FakeHost[]
): ReturnType<FakeHost["boundaries"]> {
  const at = (url: URL): FakeHost => {
    const host = hosts.find(({ api }) => api.host === url.host);
    if (!host) throw new Error(`no server at ${url.host}`);
    return host;
  };
  return {
    socket: (url) => at(url).socket(url),
    fetcher: (input, init) =>
      at(new URL(input instanceof Request ? input.url : input))
        .fetcher(input, init),
  };
}

type RequestName = Pick<RequestRef, "clientID" | "key">;

/** A client numbers its own requests: only both fields name one request. */
export function sameRequest(a?: RequestName, b?: RequestName): boolean {
  return !!a && !!b && a.clientID === b.clientID && a.key === b.key;
}

/** Reject `aborted` and call `onAbort` when the signal aborts, until released. */
export function watchAbort(
  signal: AbortSignal | null | undefined,
  onAbort: () => void,
): { aborted: Promise<never>; release: () => void } {
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  aborted.catch(() => {});
  const abort = () => {
    onAbort();
    reject(signal!.reason ?? new DOMException("aborted", "AbortError"));
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return {
    aborted,
    release: () => signal?.removeEventListener("abort", abort),
  };
}

function statusOf(reply: HostReply): CallStatus {
  return "rejected" in reply ? "rejected" : "replied";
}
