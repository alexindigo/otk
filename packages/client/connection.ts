// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson, tryParseJson } from "@otk/json";
import { browserStorage, tryStorageOperation } from "./browser-storage.ts";
import {
  clientRequestPolicyFrom,
  createRequestMetadata,
  DEFAULT_HYDRATION_SETTINGS,
  hydrationSettingsFrom,
  instanceLabel,
  messagePolicy,
  PROTOCOL_VERSION,
} from "@otk/protocol";
import type {
  CapabilityName,
  ClientFrame,
  ClientRequestPolicy,
  ContentHeadFrame,
  HarnessRoster,
  HydrationSettings,
  MessagePolicy,
  RequestControl,
  ServerFrame,
  TranscriptPosition,
  ViewLease,
} from "@otk/protocol";
import { apiBase, type AuthStatus, bootstrapRequestMetadata } from "./auth.ts";
import { Rpc } from "./rpc.ts";
import { InboxReceiver } from "./inbox-delivery.ts";
import { RequestTracker, type RequestTrackerOptions } from "./requests.ts";
import { HttpReadFailure, HttpRequests } from "./http-requests.ts";
import {
  type Feedback,
  FeedbackFailure,
  RequestFailure,
  RequestReleased,
} from "./failures.ts";
import { type PublicDefaults, publicDefaultsFrom } from "./public-defaults.ts";
import { authStatus, discoveryFailure } from "./discovery.ts";
import { actionFeedback } from "./failure-features.ts";
import { RequestLifetimes } from "./request-lifetime.ts";
import type { SidecarState } from "./sidecars.ts";
import { acceptHarnesses, instance, updateHarnesses } from "./harnesses.ts";
import { ReloadRefused } from "./reload.ts";
import { afterDelay } from "./clock.ts";
import {
  browserEnvironment,
  type ClientEnvironment,
  type EnvironmentTimer,
  observeNetworkReturn,
} from "./environment.ts";
import {
  autoUpgradeKey,
  type ContinuityMemory,
  graceElapsed,
  lost,
  newPageBuild,
  outdated,
  reached,
  refused,
  type ServerContinuity,
  type ServerIdentity,
  UNREACHABLE_GRACE_MS,
  type UpdateReason,
  welcomed,
} from "./server-continuity.ts";

/** True when the runtime can inflate binary gzip WebSocket frames natively. */
export function supportsGzipFrames(): boolean {
  return typeof DecompressionStream === "function";
}

/** Decode an incoming WebSocket message (plain UTF-8 string or gzipped binary frame). */
export function decodeWireFrame(data: unknown): string | Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) {
    return new Response(
      new Blob([data]).stream().pipeThrough(
        new DecompressionStream("gzip"),
      ),
    ).text();
  }
  if (ArrayBuffer.isView(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return new Response(
      new Blob([copy]).stream().pipeThrough(
        new DecompressionStream("gzip"),
      ),
    ).text();
  }
  if (data instanceof Blob) {
    return new Response(
      data.stream().pipeThrough(new DecompressionStream("gzip")),
    ).text();
  }
  throw new TypeError("Unsupported WebSocket frame payload");
}

interface SocketAttachment {
  sentEpoch: number;
  baseline: boolean;
  acknowledgedEpoch?: number;
  confirmsViews?: true;
  resumesTranscripts?: boolean;
  clientPing?: boolean;
  probe?: { id: number; timer?: EnvironmentTimer };
  resuming?: Set<string>;
  recovered: boolean;
  welcome?: {
    identity: ServerIdentity & { instance: string };
  };
}

/** A transition probe borrows the silence policy, bounded to 1-5 seconds. */
export function probeTimeoutMs(policy?: ClientRequestPolicy): number {
  return Math.min(
    5_000,
    Math.max(1_000, Math.floor((policy?.silencems ?? 60_000) / 4)),
  );
}

export type ConnectionInput = Pick<
  SidecarState,
  | "label"
  | "status"
  | "harness"
  | "error"
  | "feedback"
  | "continuity"
  | "roster"
  | "instanceProfile"
>;
export type ConnectionLightState =
  | "updated"
  | "connected"
  | "reachable"
  | "connecting"
  | "reconnecting"
  | "disconnected"
  | "error";
/** Partial native outages must not read as a lost OTK transport. */
export function unavailableHarnesses(connection?: ConnectionInput): string {
  const targets = connection?.roster?.instances.filter(
    function coversOutage(target) {
      return target.status !== "unavailable";
    },
  );
  if (connection?.status !== "connected" || !targets || targets.length < 2) {
    return "";
  }
  const unavailable = targets.filter((target) => target.status !== "connected");
  return unavailable.length > 0 && unavailable.length < targets.length
    ? `Unavailable agent services: ${
      unavailable.map((target) =>
        instanceLabel(target, connection.instanceProfile?.(target.id))
      ).join(", ")
    }`
    : "";
}
/** Both links must be healthy. Session work/attention never enters this owner. */
export function connectionState(
  connection?: ConnectionInput,
): ConnectionLightState {
  if (!connection) return "disconnected";
  if (
    connection.continuity?.kind === "updated" ||
    connection.status === "client outdated" ||
    connection.status === "protocol mismatch"
  ) return "updated";
  const outage = connection.continuity?.outage;
  if (outage) {
    return outage.check.kind === "back" ? "reachable" : "reconnecting";
  }
  if (
    connection.error || connection.status === "login required" ||
    connection.status === "setup required"
  ) return "error";
  if (unavailableHarnesses(connection)) return "connected";
  if (
    connection.status === "reconnecting" ||
    connection.harness === "reconnecting"
  ) return "reconnecting";
  if (
    connection.status === "connected" &&
    (connection.harness === "connected" || connection.harness === "unavailable")
  ) {
    return "connected";
  }
  return "connecting";
}

export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "login required"
  | "setup required"
  | "client outdated"
  | "protocol mismatch";
export interface ConnectionSink {
  harnesses?(value: HarnessRoster): void;
  defaults?(value: PublicDefaults): void;
  continuity?(state: ServerContinuity): void;
  status(
    state: ConnectionState,
    error?: string,
    authType?: string,
    feedback?: Feedback,
  ): void;
  frame(frame: ServerFrame): boolean | void;
}
export interface ConnectionOptions {
  retireRequestDisclosures?(scope: string): void;
  /** Application-owned lossless reload; the transport never reloads the page.
   * `spend`, when given, runs just before navigating; returning false keeps
   * the page in place. */
  reload?(spend?: () => boolean): void | Promise<void>;
  /** The one automatic upgrade per target (addendum 6): the reload keeps
   * drafts and held Sends, and the pump resumes them. `spend` is called only
   * as the page navigates, so an attempt that did not reload is not spent. */
  autoUpgrade?: {
    spent(key: string): boolean;
    spend(key: string): boolean;
  };
  page?: { build?: string };
  graceMs?: number;
  /** Application-supplied policy before this server returns its own authority. */
  policy?: ClientRequestPolicy;
  /** UI adapters acknowledge accepted state after its render opportunity. */
  afterRender?(accepted: () => void): void;
  attachments?: import("@otk/protocol").AttachmentPolicy;
  messages?: MessagePolicy;
  api?: URL;
  socket?: (url: URL) => WebSocket;
  fetcher?: typeof fetch;
  /** Clock, timers, page lifecycle and storage; the browser page by default. */
  environment?: ClientEnvironment;
  requests?: Omit<
    RequestTrackerOptions,
    "send" | "server" | "available" | "renewWindow"
  >;
}
export type ConnectionAttempt =
  | { kind: "checked"; auth: AuthStatus }
  | { kind: "failed"; cause: unknown }
  | { kind: "superseded" };
export type RecoveredConnection = {
  instance: string;
  replaced: boolean;
};
export function requestStorage(
  server: string,
  environment: ClientEnvironment = browserEnvironment(),
): RequestTrackerOptions["storage"] {
  if (!environment.storage.inPage()) return;
  const storage = browserStorage("sessionStorage", environment);
  if (!storage) return;
  const key = `otk.requests.v1:${server}`;
  return {
    load: () => {
      const value = tryStorageOperation(
        () => storage.getItem(key),
        "sessionStorage",
        environment,
      );
      // A broken payload-free resume index cannot authorize an operation.
      return value ? tryParseJson(value) : undefined;
    },
    save(value) {
      const bytes = JSON.stringify(value);
      tryStorageOperation(
        () => storage.setItem(key, bytes),
        "sessionStorage",
        environment,
      );
    },
  };
}
/** Order reconnect subscriptions so the currently selected session is always
 * subscribed first, ahead of older warm background sessions. */
export function orderedReconnectSubscriptions<T>(
  subscriptions: ReadonlyMap<string, T>,
  selectedSessionID: string | undefined,
): [string, T][] {
  if (
    selectedSessionID === undefined || !subscriptions.has(selectedSessionID)
  ) {
    return [...subscriptions];
  }
  const ordered: [string, T][] = [
    [selectedSessionID, subscriptions.get(selectedSessionID)!],
  ];
  for (const entry of subscriptions) {
    if (entry[0] !== selectedSessionID) ordered.push(entry);
  }
  return ordered;
}

/** Preserve "OTK is back" outage reachability only while transport is still
 * reconnecting; clear it once live recovery or an update takes ownership. */
export function reachedContinuity(
  previous: ServerContinuity,
  next: ServerContinuity,
): ServerContinuity {
  const { outage } = previous;
  if (!outage || next.kind === "updated" || next.kind === "live") {
    return next;
  }
  return {
    ...next,
    outage: outage.check.kind === "back" ? outage : {
      since: outage.since,
      check: { kind: "back", attempts: outage.check.attempts },
    },
  };
}

/** These streams own their ordering across selection changes. Snapshots still
 * belong to the directory, and view-specific frames belong to the selection. */
export function shouldDropStaleEpochFrame(
  frame: Pick<ServerFrame, "t" | "epoch">,
  epochs: { viewEpoch: number; directoryEpoch: number },
): boolean {
  if (
    frame.epoch === undefined ||
    frame.t === "load.chunk" ||
    frame.t === "inbox.patch" ||
    frame.t === "inbox.summaries" ||
    frame.t === "inbox.opened" ||
    frame.t === "inbox.settlement" ||
    frame.t === "inbox.entities" ||
    frame.t === "sessions.changed"
  ) return false;
  const minEpoch = frame.t === "inbox.snapshot"
    ? epochs.directoryEpoch
    : epochs.viewEpoch;
  return frame.epoch < minEpoch;
}

export class SidecarConnection {
  readonly base: URL;
  readonly attention: RequestLifetimes;
  readPermissions(
    scope: string,
    entry: import("@otk/protocol").SessionLookup,
    signal?: AbortSignal,
  ): Promise<import("@otk/protocol").PermissionRequest[]> {
    return this.attention.readPermissions(
      scope,
      entry,
      (owned) =>
        this.supports("permissions", entry(scope)?.owner)
          ? this.rpc.call("permission.list", { sessionID: scope }, owned)
          : Promise.resolve([]),
      this.messages,
      signal,
    );
  }
  readonly rpc: Rpc;
  readonly requests: RequestTracker;
  readonly http: HttpRequests;
  #socket?: WebSocket;
  #controller?: AbortController;
  readonly #environment: ClientEnvironment;
  #retry?: EnvironmentTimer;
  #retryNotBefore = 0;
  #silence?: EnvironmentTimer;
  #cancelAttachment?: () => void;
  #grace?: () => void;
  #cancelCheck?: () => void;
  #checking?: AbortController;
  readonly #stopNetworkEvents: () => void;
  #continuity: ServerContinuity;
  #memory: ContinuityMemory;
  /** The automatic upgrade target this page already attempted. */
  #upgradeAttempt?: string;
  #attempt = 0;
  #invalidFailure?: string;
  #policy?: ClientRequestPolicy;
  #stopped = false;
  #welcomed = false;
  #reloading = false;
  #subscriptions = new Map<string, () => TranscriptPosition | undefined>();
  #harnesses?: HarnessRoster;
  #principal?: string;
  get principal(): string | undefined {
    return this.#principal;
  }
  #terminalStatusListeners = new Set<
    (
      status: import("@otk/protocol").ContainerTerminalStatus | undefined,
    ) => void
  >();
  onContainerTerminal(
    listener: (
      status: import("@otk/protocol").ContainerTerminalStatus | undefined,
    ) => void,
  ): () => void {
    this.#terminalStatusListeners.add(listener);
    listener(this.containerTerminal());
    return () => this.#terminalStatusListeners.delete(listener);
  }
  containerTerminal(
    target?: string,
  ): import("@otk/protocol").ContainerTerminalStatus | undefined {
    return this.supports("containerTerminal", target)
      ? instance(this.#harnesses, target)?.containerTerminal
      : undefined;
  }
  harnessReady(target?: string): boolean {
    return this.#welcomed &&
      instance(this.#harnesses, target)?.status === "connected";
  }
  #resetHarnessAttention(
    before: HarnessRoster,
    next: HarnessRoster,
    target?: string,
  ): void {
    const affected = new Set<string>();
    for (const old of before.instances) {
      if (target !== undefined && target !== old.id) continue;
      const current = instance(next, old.id);
      if (
        !current || current.kind !== old.kind || current.status !== "connected"
      ) {
        affected.add(old.id);
      }
    }
    if (!affected.size) return;
    this.attention.resetPermissionScopes((scope, lookup) => {
      const owner = lookup(scope)?.owner ??
        (before.instances.length === 1 ? before.default : undefined);
      return owner !== undefined && affected.has(owner);
    });
  }

  #publishHarnesses(value: HarnessRoster): void {
    this.#harnesses = value;
    this.sink.harnesses?.(value);
  }
  #messages?: MessagePolicy;
  #hydrationSettings: HydrationSettings = DEFAULT_HYDRATION_SETTINGS;
  transcriptReadOutcomes = false;
  contentHead = false;
  #headListeners = new Map<string, Set<(frame: ContentHeadFrame) => void>>();
  onHead(
    sessionID: string,
    listener: (frame: ContentHeadFrame) => void,
  ): () => void {
    let listeners = this.#headListeners.get(sessionID);
    if (!listeners) {
      listeners = new Set();
      this.#headListeners.set(sessionID, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) {
        this.#headListeners.delete(sessionID);
      }
    };
  }
  /** This server leaves out message bodies the reader names. */
  transcriptBodyDigests = false;
  #foreground = false;
  #foregroundListeners = new Set<(busy: boolean) => void>();
  /** The selected session is synchronizing; background reads wait for it. */
  get foregroundBusy(): boolean {
    return this.#foreground;
  }
  foreground(busy: boolean): void {
    if (this.#foreground === busy) return;
    this.#foreground = busy;
    for (const listener of this.#foregroundListeners) listener(busy);
  }
  onForeground(listener: (busy: boolean) => void): () => void {
    this.#foregroundListeners.add(listener);
    return () => this.#foregroundListeners.delete(listener);
  }
  #attachments?: import("@otk/protocol").AttachmentPolicy;
  #auth?: AuthStatus;
  #view: ViewLease = { epoch: 0, crumbs: [], rows: [] };
  #directoryEpoch = 0;
  #selectionGeneration = 0;
  #page: "waiting" | "accepted" | "settled" = "waiting";
  #attachment?: SocketAttachment;
  #nextProbeID = 1;
  #recoveredListeners = new Set<(connection: RecoveredConnection) => void>();
  onRecovered(listener: (connection: RecoveredConnection) => void): () => void {
    this.#recoveredListeners.add(listener);
    return () => this.#recoveredListeners.delete(listener);
  }
  /** Capture selection and transport generations before acquiring its first page. */
  firstPage(sessionID: string): () => void {
    if (this.#page !== "waiting" || this.#view.selected !== sessionID) {
      return () => {};
    }
    const generation = this.#selectionGeneration, controller = this.#controller;
    return () => {
      const accepted = () => {
        if (
          generation !== this.#selectionGeneration ||
          controller !== this.#controller ||
          this.#view.selected !== sessionID || this.#page !== "waiting"
        ) return;
        this.#page = "accepted";
        this.#settlePage();
      };
      if (this.options.afterRender) this.options.afterRender(accepted);
      else queueMicrotask(accepted);
    };
  }
  #settlePage(): void {
    const attachment = this.#attachment, { epoch, selected } = this.#view;
    if (
      this.#page !== "accepted" || !selected || !attachment ||
      !this.connected ||
      (attachment.confirmsViews && attachment.acknowledgedEpoch !== epoch)
    ) return;
    this.#page = "settled";
    this.send({ t: "view.settled", epoch, sessionID: selected });
  }
  get viewEpoch(): number {
    return this.#view.epoch;
  }
  /** The epoch that last changed the view lease's project directory. */
  get viewDirectoryEpoch(): number {
    return this.#directoryEpoch;
  }
  /** The project directory the current view lease names, if any. */
  get viewDirectory(): string | undefined {
    return this.#view.directory;
  }
  /** Last-good resources do not imply a currently welcomed live transport. */
  get connected(): boolean {
    return this.#welcomed && this.#socket?.readyState === WebSocket.OPEN;
  }
  /** Retain demand across reconnects, independently of request admission. */
  view(value: Omit<ViewLease, "epoch">): void {
    if (
      JSON.stringify({ ...this.#view, epoch: undefined }) ===
        JSON.stringify({ ...value, epoch: undefined })
    ) return;
    const directoryChanged = value.directory !== this.#view.directory;
    if (value.selected !== this.#view.selected) {
      this.#selectionGeneration++;
      this.#page = "waiting";
    }
    const nextEpoch = this.#view.epoch + 1;
    if (directoryChanged) this.#directoryEpoch = nextEpoch;
    this.#view = {
      ...value,
      crumbs: [...value.crumbs],
      rows: [...value.rows],
      references: value.references?.slice(),
      epoch: nextEpoch,
    };
    this.#reconcileView();
  }
  #reconcileView(): void {
    const attachment = this.#attachment;
    if (
      !this.connected || !attachment ||
      attachment.sentEpoch === this.#view.epoch
    ) return;
    attachment.sentEpoch = this.#view.epoch;
    this.send({ t: "view", ...this.#view });
    // An overtaken hello can only have published a baseline for the old
    // epoch. A patch cannot initialize a replacement socket's index replica.
    if (attachment.confirmsViews && !attachment.baseline) {
      this.send({ t: "resnapshot" });
    }
  }
  #recover(): void {
    const attachment = this.#attachment, welcome = attachment?.welcome;
    if (
      !attachment || !welcome || attachment.recovered ||
      (attachment.confirmsViews &&
        (!attachment.baseline ||
          attachment.acknowledgedEpoch !== this.#view.epoch))
    ) return;
    attachment.recovered = true;
    this.#cancelAttachment?.();
    this.#cancelAttachment = undefined;
    this.#clearGrace();
    this.#attempt = 0;
    const identity = welcome.identity;
    const previous = this.#memory.current?.instance;
    const result = welcomed(this.#continuity, this.#memory, identity);
    this.#memory = result.memory;
    this.#publishReached(result.state);
    if (this.#attachment !== attachment) return;
    this.sink.status("connected");
    for (const listener of this.#recoveredListeners) {
      if (this.#attachment !== attachment) break;
      listener({
        instance: identity.instance,
        replaced: previous !== undefined && previous !== identity.instance,
      });
    }
  }
  get attachments(): import("@otk/protocol").AttachmentPolicy | undefined {
    return this.#attachments ?? this.options.attachments;
  }
  get messages(): MessagePolicy | undefined {
    return this.#messages ?? this.options.messages;
  }
  get hydrationSettings(): HydrationSettings {
    return this.#hydrationSettings;
  }
  constructor(
    baseUrl: string,
    readonly sink: ConnectionSink,
    readonly options: ConnectionOptions = {},
  ) {
    const environment = this.#environment = options.environment ??
      browserEnvironment();
    this.#continuity = { kind: "away", since: environment.now() };
    this.base = options.api ?? apiBase(baseUrl);
    this.attention = new RequestLifetimes(
      undefined,
      options.retireRequestDisclosures,
      options.requests?.sidecarId ?? this.base.href,
    );
    this.#memory = { page: options.page };
    this.#policy = options.policy && clientRequestPolicyFrom(options.policy);
    const metadata = createRequestMetadata();
    this.requests = new RequestTracker({
      ...options.requests,
      server: this.base.href,
      storage: options.requests?.storage ??
        requestStorage(this.base.href, environment),
      kind: options.requests?.kind ??
        ((method) =>
          metadata.get(method)?.kind ??
            bootstrapRequestMetadata[method]?.kind ??
            "mutation"),
      available: (control) => this.#welcomed || this.#bootstrap(control),
      renewWindow: () => {
        this.#retire();
        this.#schedule();
      },
      send: (control) => this.#route(control),
    });
    this.rpc = new Rpc((frame) => this.send(frame), this.requests);
    this.requests.observeOperations((state, result) =>
      this.attention.receiveReplyResult(state, result)
    );
    this.http = new HttpRequests({
      base: this.base,
      tracker: this.requests,
      fetcher: options.fetcher,
      policy: this.#policy,
    });
    this.#stopNetworkEvents = observeNetworkReturn(
      environment.lifecycle,
      () => this.#onNetworkReturn(),
    );
    this.sink.continuity?.(this.#continuity);
    this.#startGrace();
  }
  #bootstrap(control: RequestControl): boolean {
    if (control.t === "request") return control.ref.window === "bootstrap";
    const items = control.t === "request.resume" ? control.items : control.refs;
    return items.some((item) =>
      ("ref" in item ? item.ref : item).window === "bootstrap"
    );
  }
  #route(control: RequestControl): void {
    if (control.t === "request") {
      if (control.ref.window === "bootstrap") this.http.send(control);
      else this.send(control);
      return;
    }
    if (control.t === "request.resume") {
      const http = control.items.filter(({ ref }) =>
          ref.window === "bootstrap"
        ),
        ws = control.items.filter(({ ref }) => ref.window !== "bootstrap");
      if (http.length) this.http.send({ ...control, items: http });
      if (ws.length) this.send({ ...control, items: ws });
    } else if (control.t === "request.release") {
      const http = control.refs.filter((ref) => ref.window === "bootstrap"),
        ws = control.refs.filter((ref) => ref.window !== "bootstrap");
      if (http.length) this.http.send({ ...control, refs: http });
      if (ws.length) this.send({ ...control, refs: ws });
    } else {
      const http = control.refs.filter(({ ref }) => ref.window === "bootstrap"),
        ws = control.refs.filter(({ ref }) => ref.window !== "bootstrap");
      if (http.length) this.http.send({ ...control, refs: http });
      if (ws.length) this.send({ ...control, refs: ws });
    }
  }
  send(frame: ClientFrame): void {
    if (!this.#welcomed || this.#socket?.readyState !== WebSocket.OPEN) {
      throw new Error("Sidecar is not connected");
    }
    this.#socket.send(JSON.stringify(frame));
  }
  supports(capability: CapabilityName, target?: string): boolean {
    return this.#welcomed &&
      (instance(this.#harnesses, target)?.capabilities.includes(capability) ??
        false);
  }
  subscribe(
    sessionID: string,
    enabled: boolean,
    position: () => TranscriptPosition | undefined = () => undefined,
  ): void {
    if (enabled) this.#subscriptions.set(sessionID, position);
    else this.#subscriptions.delete(sessionID);
    if (!this.#welcomed) return;
    if (enabled) this.#sendSubscribe(sessionID, position);
    else this.send({ t: "unsubscribe", sessionID });
  }
  /** A first open and a reconnect continue from a held position alike. */
  #sendSubscribe(
    sessionID: string,
    position: () => TranscriptPosition | undefined,
  ): void {
    const attachment = this.#attachment;
    const from = attachment?.resumesTranscripts ? position() : undefined;
    if (attachment && from) {
      (attachment.resuming ??= new Set()).add(sessionID);
    }
    this.send({ t: "subscribe", sessionID, from });
  }
  resumingTranscript(sessionID: string): boolean {
    return this.#attachment?.resuming?.has(sessionID) ?? false;
  }
  /** Retire a pending transcript.resume wait (for example after a local
   * timeout) so a late resume frame is ignored and foreground publication no
   * longer counts it busy. */
  retireTranscriptResume(sessionID: string): boolean {
    return this.#attachment?.resuming?.delete(sessionID) ?? false;
  }
  async connect(discovered?: AuthStatus): Promise<ConnectionAttempt> {
    if (this.#stopped) return { kind: "superseded" };
    this.#retire();
    const controller = this.#controller = new AbortController();
    const current = () =>
      this.#controller === controller && !controller.signal.aborted &&
      !this.#stopped;
    // HTTP bootstrap, opening a socket, and accepting its view are one
    // attempt. A ping (or any other traffic) only proves socket liveness.
    this.#cancelAttachment = afterDelay(UNREACHABLE_GRACE_MS, () => {
      if (!current()) return;
      this.#retire();
      this.#schedule();
    }, this.#environment);
    this.sink.status(this.#attempt === 0 ? "connecting" : "reconnecting");
    try {
      const auth = authStatus(
        discovered ?? await this.http.read<AuthStatus>("session", {
          signal: controller.signal,
          owner: "connection",
        }),
        this.base.href,
      );
      if (!current()) return { kind: "superseded" };
      this.#invalidFailure = undefined;
      this.#auth = auth;
      const defaults = publicDefaultsFrom(auth.defaults);
      if (defaults) this.sink.defaults?.(defaults);
      this.#policy = clientRequestPolicyFrom(auth.requests.policy);
      this.http.policy(this.#policy);
      if (auth.setupRequired || !auth.authenticated) {
        this.#cancelAttachment?.();
        this.#cancelAttachment = undefined;
        this.#clearGrace();
        this.#publishReached(reached(this.#continuity));
        this.requests.authenticationRequired();
        this.sink.status(
          auth.setupRequired ? "setup required" : "login required",
          undefined,
          auth.authType,
        );
        return { kind: "checked", auth: this.#auth };
      }
      const url = new URL("ws", this.base);
      url.protocol =
        globalThis.location?.protocol === "https:" || url.protocol === "https:"
          ? "wss:"
          : "ws:";
      const socket = this.#socket = this.options.socket?.(url) ??
        new WebSocket(url);
      if ("binaryType" in socket) {
        (socket as { binaryType: string }).binaryType = "arraybuffer";
      }
      const environment = this.#environment;
      const hidden = () => environment.lifecycle.visibility() === "hidden";
      const watchSilence = () => {
        environment.clearTimeout(this.#silence);
        const policy = this.#policy;
        if (!policy || !this.#attachment || hidden()) return;
        this.#silence = environment.setTimeout(() => {
          if (current() && !hidden()) {
            this.#retire();
            this.#schedule();
          }
        }, policy.silencems);
      };
      // A renderer clock expiring after suspension cannot prove wire silence.
      // On return give incoming frames a full opportunity to be delivered.
      const watchVisibility = () => {
        watchSilence();
        if (hidden() && this.#attachment) this.#clearProbe(this.#attachment);
      };
      environment.lifecycle.onVisibilityChange(watchVisibility, {
        signal: controller.signal,
      });
      socket.onopen = () => {
        if (current() && socket === this.#socket) {
          this.#attachment = {
            sentEpoch: this.#view.epoch,
            baseline: false,
            recovered: false,
          };
          socket.send(
            JSON.stringify({
              t: "hello",
              protocol: PROTOCOL_VERSION,
              view: this.#view,
              transcriptResume: true,
              socketHeartbeat: true,
              inboxFlow: true,
              contentHead: true,
              clientPing: true,
              ...(supportsGzipFrames() ? { compress: "gzip" as const } : {}),
            }),
          );
        }
      };
      const inboxDelivery = new InboxReceiver();
      const handleRaw = (data: string) => {
        const attachment = this.#attachment;
        if (!current() || socket !== this.#socket || !attachment) return;
        let delivery: ReturnType<InboxReceiver["receive"]>;
        try {
          const frame: ServerFrame = parseJson(data);
          if (!frame || typeof frame.t !== "string") throw new TypeError();
          if (frame.t === "pong") {
            watchSilence();
            if (attachment.probe?.id === frame.id) this.#clearProbe(attachment);
            return;
          }
          // Count wire activity even before a fragmented Inbox is assembled or
          // a stale view epoch is discarded. Only its matching pong ends a probe.
          this.#watchProbe(attachment);
          delivery = inboxDelivery.receive(frame);
        } catch {
          this.#retire();
          this.#schedule();
          return;
        }
        try {
          if (delivery.frame) receive(delivery.frame, attachment);
          else {
            watchSilence();
            if (
              shouldDeferUnreachableGrace({
                welcomed: this.#welcomed,
                recovered: attachment.recovered,
              })
            ) this.#deferGrace();
          }
        } catch (cause) {
          if (delivery.credit === undefined) throw cause;
          this.#retire();
          this.#schedule();
          return;
        }
        if (
          delivery.credit !== undefined && current() &&
          socket === this.#socket && this.#welcomed
        ) {
          this.send({ t: "inbox.applied", credit: delivery.credit });
        }
      };
      let decodeChain: Promise<void> | undefined;
      socket.onmessage = ({ data }) => {
        if (!current() || socket !== this.#socket || !this.#attachment) return;
        if (typeof data === "string" && !decodeChain) {
          handleRaw(data);
          return;
        }
        const previous = decodeChain
          ? decodeChain.catch(() => {})
          : Promise.resolve();
        const next = previous.then(async () => {
          if (!current() || socket !== this.#socket || !this.#attachment) {
            return;
          }
          let raw: string;
          try {
            raw = await decodeWireFrame(data);
          } catch {
            this.#retire();
            this.#schedule();
            return;
          }
          handleRaw(raw);
        }).finally(() => {
          if (decodeChain === next) decodeChain = undefined;
        });
        decodeChain = next;
      };
      const receive = (frame: ServerFrame, attachment: SocketAttachment) => {
        if (
          shouldDropStaleEpochFrame(frame, {
            viewEpoch: this.#view.epoch,
            directoryEpoch: this.#directoryEpoch,
          })
        ) return;
        watchSilence();
        if (
          shouldDeferUnreachableGrace({
            welcomed: this.#welcomed,
            recovered: attachment.recovered,
            frameType: frame.t,
          })
        ) this.#deferGrace();
        if (frame.t === "ping") {
          socket.send(JSON.stringify({ t: "pong" }));
          return;
        }
        if (frame.t === "welcome") {
          if (this.#welcomed) return;
          const facts = {
            protocol: frame.protocol,
            build: frame.sidecar?.build,
          };
          if (frame.protocol !== PROTOCOL_VERSION) {
            this.#refuseAttachment("protocol", facts);
            return;
          }
          let harnesses: HarnessRoster;
          try {
            if (
              typeof frame.sidecar?.instance !== "string" ||
              typeof frame.requests?.window?.id !== "string"
            ) throw new TypeError();
            harnesses = acceptHarnesses(frame);
            this.#messages = messagePolicy(frame.messages);
            this.#hydrationSettings = frame.hydrationSettings === undefined
              ? DEFAULT_HYDRATION_SETTINGS
              : hydrationSettingsFrom(frame.hydrationSettings);
            this.transcriptReadOutcomes = frame.transcriptReadOutcomes === true;
            this.contentHead = frame.contentHead === true;
            this.transcriptBodyDigests = frame.transcriptBodyDigests === true;
            attachment.resumesTranscripts = frame.transcriptResume === true;
            attachment.clientPing = frame.clientPing === true;
            this.#attachments = frame.attachments;
            this.#policy = clientRequestPolicyFrom(frame.requests.policy);
          } catch {
            this.#refuseAttachment("welcome", facts);
            return;
          }
          attachment.welcome = {
            identity: {
              build: frame.sidecar.build,
              instance: frame.sidecar.instance,
            },
          };
          attachment.confirmsViews = frame.viewAcknowledgements;
          if (!current()) return;
          this.#welcomed = true;
          this.#retryNotBefore = 0;
          this.#cancelAttachment?.();
          this.#cancelAttachment = undefined;
          if (
            shouldDeferUnreachableGrace({
              welcomed: this.#welcomed,
              recovered: attachment.recovered,
              frameType: frame.t,
            })
          ) this.#deferGrace();
          this.#principal = frame.requests.principal;
          this.#publishHarnesses(harnesses);
          this.http.policy(this.#policy);
          this.#reconcileView();
          for (
            const [id, position] of orderedReconnectSubscriptions(
              this.#subscriptions,
              this.#view.selected,
            )
          ) {
            this.#sendSubscribe(id, position);
          }
          this.requests.connect(
            frame.requests.window,
            this.#policy.resumebatch,
            frame.requests.principal,
          );
          if (!current()) return;
          if (!attachment.confirmsViews) this.#recover();
          this.#settlePage();
        }
        if (frame.t === "error" && frame.code === "protocol") {
          this.#refuseAttachment("protocol", {
            protocol: frame.protocol,
            build: frame.build,
          });
          return;
        }
        if (!this.#welcomed) return;
        if (frame.t === "content.head") {
          const listeners = this.#headListeners.get(frame.sessionID);
          if (listeners) {
            for (const listener of [...listeners]) listener(frame);
          }
        }
        if (frame.t === "transcript.resume") {
          if (!attachment.resuming?.delete(frame.sessionID)) return;
        }
        if (frame.t === "view.ready") {
          if (frame.epoch === attachment.sentEpoch) {
            attachment.acknowledgedEpoch = frame.epoch;
            this.#settlePage();
            this.#recover();
          }
          return;
        }
        if (
          attachment.confirmsViews && !attachment.baseline &&
          frame.t === "index.patch"
        ) return;
        this.rpc.receive(frame);
        if (frame.t === "harness" && this.#harnesses) {
          const before = this.#harnesses;
          const next = updateHarnesses(before, frame);
          if (next !== before) {
            const target = instance(next, frame.target?.id);
            this.#resetHarnessAttention(
              before,
              next,
              frame.roster !== undefined ? undefined : target?.id,
            );
            this.#publishHarnesses(next);
            if (frame.roster !== undefined || target?.id === next.default) {
              for (const listener of this.#terminalStatusListeners) {
                listener(this.containerTerminal());
              }
            }
          }
        }
        const accepted = this.sink.frame(frame);
        if (!current() || socket !== this.#socket) return;
        if (
          accepted !== false && frame.epoch !== undefined &&
          (frame.t === "index.snapshot" || frame.t === "index.patch")
        ) {
          this.send({ t: "index.applied", epoch: frame.epoch, rev: frame.rev });
          if (frame.t === "index.snapshot") {
            attachment.baseline = true;
            this.#recover();
          }
        }
      };
      socket.onclose = () => {
        if (current() && socket === this.#socket) {
          this.#retire();
          this.#schedule();
        }
      };
      return { kind: "checked", auth: this.#auth };
    } catch (cause) {
      if (current() && !(cause instanceof RequestReleased)) {
        const invalid =
          cause instanceof HttpReadFailure && cause.kind === "invalid" ||
          cause instanceof FeedbackFailure;
        const feedback = !invalid && !(cause instanceof RequestFailure)
          ? undefined
          : actionFeedback(
            cause instanceof FeedbackFailure || cause instanceof RequestFailure
              ? cause
              : discoveryFailure(
                this.base.href,
                cause instanceof HttpReadFailure
                  ? cause.reason
                  : "the browser could not open the OTK connection",
                "Check that the server and this page run matching OTK versions",
              ),
          );
        const failure = feedback?.text;
        // A fresh connection must confirm malformed data before it becomes an
        // error. Readiness, transport gaps and reset volatile receipts never do.
        const persistent = invalid && failure !== undefined &&
          failure === this.#invalidFailure;
        this.#invalidFailure = invalid ? failure : undefined;
        this.#retire();
        this.#schedule(
          cause instanceof HttpReadFailure ? cause.retryAfter : undefined,
          persistent || cause instanceof RequestFailure ? feedback : undefined,
        );
        return { kind: "failed", cause };
      }
      return { kind: "superseded" };
    }
  }
  #schedule(retryAfter = 0, feedback?: Feedback): void {
    if (this.#stopped) return;
    const now = this.#environment.now();
    this.#retryNotBefore = Math.max(
      this.#retryNotBefore,
      retryAfter > 0 ? now + retryAfter : 0,
    );
    this.#publish(lost(this.#continuity, this.#environment.now()));
    this.#startGrace();
    const attempt = this.#attempt++;
    if (this.#policy) {
      this.#retry = this.#environment.setTimeout(
        () => void this.connect(),
        Math.max(
          this.#retryNotBefore - now,
          Math.min(
            this.#policy.retrybase * 2 ** Math.min(attempt, 30),
            this.#policy.retrymax,
          ),
        ),
      );
    }
    this.sink.status("reconnecting", feedback?.text, undefined, feedback);
  }
  #publish(next: ServerContinuity): void {
    if (next === this.#continuity) return;
    this.#continuity = next;
    this.sink.continuity?.(next);
    const upgrade = autoUpgradeKey(next, this.#memory);
    const auto = this.options.autoUpgrade;
    if (upgrade && auto && upgrade !== this.#upgradeAttempt) {
      // One attempt per target in this page, whatever its outcome, so a
      // refusal's own publication cannot start another attempt.
      this.#upgradeAttempt = upgrade;
      if (!auto.spent(upgrade)) void this.reload(() => auto.spend(upgrade));
    }
  }
  #startGrace(): void {
    if (this.#continuity.kind !== "away" || this.#grace !== undefined) return;
    this.#grace = afterDelay(
      this.options.graceMs ?? UNREACHABLE_GRACE_MS,
      () => {
        this.#grace = undefined;
        const next = graceElapsed(this.#continuity);
        if (next.kind !== "unreachable") return;
        this.#scheduleCheck(next, next.since);
      },
      this.#environment,
    );
  }
  #onNetworkReturn(): void {
    if (this.#stopped || this.#reloading) return;
    const attachment = this.#attachment;
    if (
      this.connected && attachment?.clientPing &&
      this.#environment.lifecycle.visibility() !== "hidden" && !attachment.probe
    ) {
      const id = this.#nextProbeID++;
      attachment.probe = { id };
      try {
        this.send({ t: "ping", id });
      } catch {
        this.#probeFailed(attachment);
        return;
      }
      this.#watchProbe(attachment);
    }
    const { outage } = this.#continuity;
    if (outage && outage.check.kind !== "back") void this.#checkNow();
    if (
      !shouldWakePendingRetry({
        stopped: this.#stopped,
        reloading: this.#reloading,
        welcomed: this.#welcomed,
        connecting: this.#controller !== undefined,
        retryPending: this.#retry !== undefined,
        now: this.#environment.now(),
        retryNotBefore: this.#retryNotBefore,
      })
    ) return;
    this.#environment.clearTimeout(this.#retry);
    this.#retry = undefined;
    void this.connect();
  }
  /** A proven probe failure starts one outage, even while bootstrap is pending. */
  #probeFailed(attachment: SocketAttachment): void {
    if (this.#attachment !== attachment) return;
    this.#retire();
    this.#publish(lost(this.#continuity, this.#environment.now()));
    this.#startGrace();
    if (this.#attempt === 0) this.#attempt = 1;
    void this.connect();
  }
  #clearProbe(attachment: SocketAttachment): void {
    this.#environment.clearTimeout(attachment.probe?.timer);
    attachment.probe = undefined;
  }
  #watchProbe(attachment: SocketAttachment): void {
    const probe = attachment.probe;
    if (!probe) return;
    const environment = this.#environment;
    environment.clearTimeout(probe.timer);
    if (environment.lifecycle.visibility() === "hidden") {
      this.#clearProbe(attachment);
      return;
    }
    const timer = environment.setTimeout(() => {
      if (
        this.#attachment !== attachment || attachment.probe !== probe ||
        probe.timer !== timer
      ) return;
      if (environment.lifecycle.visibility() === "hidden") {
        this.#clearProbe(attachment);
        return;
      }
      this.#probeFailed(attachment);
    }, probeTimeoutMs(this.#policy));
    probe.timer = timer;
  }
  #scheduleCheck(state: ServerContinuity, since: number, attempts = 0): void {
    const delay = Math.min(
      10_000,
      1000 * 2 ** Math.min(attempts, 4),
    );
    this.#cancelCheck = afterDelay(
      delay,
      () => void this.#checkNow(),
      this.#environment,
    );
    this.#publish({
      ...state,
      outage: {
        since,
        check: {
          kind: "waiting",
          nextCheckAt: this.#environment.now() + delay,
          waitMs: delay,
          attempts,
        },
      },
    });
  }
  async #checkNow(): Promise<void> {
    const { outage } = this.#continuity;
    if (!outage || outage.check.kind === "back" || this.#checking) return;
    this.#cancelCheck?.();
    this.#cancelCheck = undefined;
    const check = this.#checking = new AbortController();
    const attempts = outage.check.attempts + 1;
    this.#publish({
      ...this.#continuity,
      outage: { since: outage.since, check: { kind: "checking", attempts } },
    });
    const health = await this.http.health(check.signal, !!this.#memory.page);
    if (this.#checking !== check) return;
    this.#checking = undefined;
    if (health.kind === "reachable") {
      if (
        health.identity && newPageBuild(this.#memory, health.identity.build)
      ) {
        // A serving-origin health response identifies reloadable assets, but
        // does not adjudicate wire compatibility. Keep attempting attachment.
        this.#publishReached(outdated(
          this.#continuity,
          "attachment",
          health.identity,
        ));
      } else this.#publishReached(this.#continuity);
      this.#wakeReconnect();
    } else this.#scheduleCheck(this.#continuity, outage.since, attempts);
  }
  #wakeReconnect(): void {
    if (
      this.#environment.now() < this.#retryNotBefore ||
      !shouldWakeReconnect({
        reloading: this.#reloading,
        stopped: this.#stopped,
        welcomed: this.#welcomed,
        connecting: this.#controller !== undefined,
        retryPending: this.#retry !== undefined,
        attempt: this.#attempt,
      })
    ) return;
    this.#environment.clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#attempt = 0;
    void this.connect();
  }
  #stopChecks(): void {
    this.#cancelCheck?.();
    this.#cancelCheck = undefined;
    this.#checking?.abort();
    this.#checking = undefined;
  }
  #publishReached(next: ServerContinuity): void {
    this.#stopChecks();
    this.#publish(reachedContinuity(this.#continuity, next));
  }
  dismissOutage(since: number): void {
    if (this.#continuity.outage?.since !== since) return;
    this.#stopChecks();
    this.#publish({ ...this.#continuity, outage: undefined });
  }
  #clearGrace(): void {
    this.#grace?.();
    this.#grace = undefined;
  }
  #deferGrace(): void {
    if (this.#grace === undefined) return;
    this.#clearGrace();
    this.#startGrace();
  }
  #retire(): void {
    this.#selectionGeneration++;
    this.#page = "waiting";
    if (this.#attachment) this.#clearProbe(this.#attachment);
    this.#attachment = undefined;
    this.#cancelAttachment?.();
    this.#cancelAttachment = undefined;
    this.#controller?.abort();
    this.#controller = undefined;
    this.#environment.clearTimeout(this.#retry);
    this.#environment.clearTimeout(this.#silence);
    this.#retry = undefined;
    if (this.#stopped || this.#environment.now() >= this.#retryNotBefore) {
      this.#retryNotBefore = 0;
    }
    this.#welcomed = false;
    this.attention.resetPermissionScopes();
    this.requests.disconnect();
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    }
  }
  #refuseAttachment(
    reason: Extract<UpdateReason, "protocol" | "welcome">,
    facts: { protocol?: number; build?: string },
  ): void {
    // Retire transport, not captured mutation/input custody. Reload owns that.
    this.#stopped = true;
    this.#retire();
    this.requests.clientOutdated();
    this.#clearGrace();
    this.#publishReached(outdated(this.#continuity, reason, facts));
    this.sink.status("client outdated");
  }
  /** Reload reads this owner's reachability only: while a check is still
   * unanswered it checks now; otherwise it reloads, without probing again. */
  async reload(spend?: () => boolean): Promise<void> {
    const { outage } = this.#continuity;
    if (outage && outage.check.kind !== "back") {
      await this.#checkNow();
      return;
    }
    if (!this.options.reload) return;
    this.#publish(refused(this.#continuity));
    this.#reloading = true;
    try {
      await this.options.reload(spend);
    } catch (cause) {
      console.error("Reload checkpoint diagnostic", cause);
      this.#publish(refused(
        this.#continuity,
        cause instanceof ReloadRefused
          ? cause.message
          : "Your work could not be saved for Reload. This page has not reloaded.",
      ));
    } finally {
      this.#reloading = false;
    }
  }
  async login(input: { username: string; password: string }): Promise<void> {
    await this.http.start("login", input, { owner: "login" }).result;
    const attempt = await this.connect();
    if (attempt.kind === "failed") throw attempt.cause;
    if (attempt.kind === "superseded") return;
    if (!attempt.auth.authenticated && !attempt.auth.setupRequired) {
      const failure = discoveryFailure(
        this.base.href,
        "OTK accepted sign-in, but this page is still not authenticated",
        "Open that server's OTK page and check browser cookie settings before signing in again",
      );
      // A reconnect remounts the login form. The connection owns this result.
      this.sink.status(
        "login required",
        actionFeedback(failure)?.text,
        attempt.auth.authType,
        actionFeedback(failure),
      );
      throw failure;
    }
  }
  async setup(
    input: { type: string; username: string; password: string },
  ): Promise<void> {
    await this.http.start("setup", input, { owner: "setup" }).result;
    const attempt = await this.connect();
    if (attempt.kind === "failed") throw attempt.cause;
  }
  stop(): void {
    this.#stopped = true;
    this.#stopNetworkEvents();
    this.#stopChecks();
    this.#clearGrace();
    this.#retire();
    this.#subscriptions.clear();
    this.#recoveredListeners.clear();
    this.#headListeners.clear();
    this.#foregroundListeners.clear();
    this.requests.stop();
    void this.http.stop();
  }
}

/** A network hint may bypass local backoff, never the server's retry floor. */
export function shouldWakePendingRetry(input: {
  stopped: boolean;
  reloading: boolean;
  welcomed: boolean;
  connecting: boolean;
  retryPending: boolean;
  now: number;
  retryNotBefore: number;
}): boolean {
  return !input.stopped && !input.reloading && !input.welcomed &&
    !input.connecting && input.retryPending &&
    input.now >= input.retryNotBefore;
}

/** Decide whether a reachable health probe should cancel backoff and wake WS connect immediately. */
export function shouldWakeReconnect(state: {
  reloading: boolean;
  stopped: boolean;
  welcomed: boolean;
  connecting: boolean;
  retryPending: boolean;
  attempt: number;
}): boolean {
  if (state.reloading || state.stopped || state.welcomed || state.connecting) {
    return false;
  }
  return state.retryPending || state.attempt > 0;
}

/** Decide whether an active socket event on a welcomed connection should defer
 * the startup unreachable grace timer while baseline frames stream. */
export function shouldDeferUnreachableGrace(state: {
  welcomed: boolean;
  recovered: boolean;
  frameType?: ServerFrame["t"];
}): boolean {
  return state.welcomed && !state.recovered && state.frameType !== "ping";
}
