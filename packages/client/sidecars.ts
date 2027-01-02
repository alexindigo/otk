// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { randomID } from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { equalRecordContent } from "./reconcile-keyed.ts";
import type {
  CapabilityName,
  ExecutionProfile,
  HarnessRoster,
  HarnessState,
  ServerFrame,
} from "@otk/protocol";
import { apiBase, bootstrapRequestMetadata, normalizeBase } from "./auth.ts";
import {
  createDiscovery,
  type Discovery,
  discoveryFailure,
  type DiscoveryState,
} from "./discovery.ts";
import { type Feedback, FeedbackFailure } from "./failures.ts";
import { HttpRequests } from "./http-requests.ts";
import { reportDiagnostic } from "./diagnostics.ts";
import { browserStorage, tryStorageOperation } from "./browser-storage.ts";
import type { PublicDefaults } from "./public-defaults.ts";
import type { ServerContinuity } from "./server-continuity.ts";
import {
  type ConnectionOptions,
  type ConnectionState,
  SidecarConnection,
} from "./connection.ts";
import { instance } from "./harnesses.ts";

export interface SidecarSpec {
  id: string;
  baseUrl: string;
  label: string;
  /** True when the remote label was derived automatically (Name left blank). */
  autoLabel?: true;
}
export interface SidecarState extends SidecarSpec {
  status: ConnectionState;
  /** Transport has welcomed; the current view's baselines are still attaching. */
  attaching?: true;
  harness: HarnessState;
  continuity?: ServerContinuity;
  error?: string;
  /** Retain the owner's facts instead of reparsing the compatibility text. */
  feedback?: Feedback;
  authType?: string;
  capabilities: readonly CapabilityName[];
  /** Last roster accepted by the socket owner; transport authority is separate. */
  roster?: HarnessRoster;
  /** Reads the principal's Programs owner without storing a second copy. */
  instanceProfile?(target: string): ExecutionProfile | undefined;
  /** Changes on each welcomed transport connection, including reconnects. */
  connectionVersion?: number;
  defaults?: PublicDefaults;
}
/** The connection a server is on. While it attaches, `connectionVersion` still
 * names the one before; what is read meanwhile belongs to the new one. */
export function connectionGeneration(
  server: Pick<SidecarState, "status" | "attaching" | "connectionVersion">,
): number {
  return (server.connectionVersion ?? 0) +
    (server.attaching && server.status !== "connected" ? 1 : 0);
}
export const LOCAL_SIDECAR = "local";
export const DEFAULT_LOCAL_SIDECAR_LABEL = "This server";
const LOCAL_LABEL_PREFIX = "otk.local-sidecar.v1:";

export interface CachedLocalLabel {
  label: string;
  configured?: true;
}

export interface SidecarLabelInput {
  /** Server display name advertised by `welcome.sidecar.name`. */
  serverName?: string;
  /** True when `serverName` came from explicit server config (`[server].name` / `OTK_SERVER_NAME`). */
  nameConfigured?: boolean;
  /** Hostname from the URL used to reach this server. */
  urlHostname?: string;
  /** Cached last-known label from a prior welcome (only used before live welcome). */
  cached?: CachedLocalLabel;
  /** Final fallback when no name, named host, or cached label exists. */
  fallback?: string;
}

/** True when a URL hostname is a meaningful machine/domain name rather than
 * localhost, loopback, or a raw IP literal. */
export function isNamedHostname(hostname: string): boolean {
  const host = hostname.trim().replace(/\.$/, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (host.startsWith("[") || host.includes(":")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || /^\d+$/.test(host)) {
    return false;
  }
  return true;
}

/** Single deterministic display-name resolver shared by local and auto-labelled
 * remote sidecars. */
export function resolveSidecarLabel(input: SidecarLabelInput): string {
  const serverName = input.serverName?.trim() || undefined;
  if (serverName && input.nameConfigured) return serverName;
  const cachedLabel = input.cached?.label.trim() || undefined;
  if (!serverName && cachedLabel && input.cached?.configured) {
    return cachedLabel;
  }
  const urlHost = input.urlHostname?.trim().replace(/\.$/, "") || undefined;
  if (urlHost && isNamedHostname(urlHost)) return urlHost;
  if (serverName) return serverName;
  if (cachedLabel) return cachedLabel;
  return input.fallback ?? DEFAULT_LOCAL_SIDECAR_LABEL;
}

export function readCachedLocalLabel(
  storage: Pick<Storage, "getItem"> | null,
  apiHref: string | undefined,
): CachedLocalLabel | undefined {
  if (!storage || !apiHref) return undefined;
  let raw: string | null;
  try {
    raw = storage.getItem(`${LOCAL_LABEL_PREFIX}${apiHref}`);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  try {
    const parsed = parseJson<unknown>(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.label !== "string") return undefined;
    const label = record.label.trim();
    if (!label) return undefined;
    return record.configured === true ? { label, configured: true } : { label };
  } catch {
    return undefined;
  }
}

export function readSidecars(
  storage: Pick<Storage, "getItem"> | null,
  report: (error: unknown) => void = (error) =>
    console.error("Saved sidecar configuration rejected", error),
  localLabel: string = DEFAULT_LOCAL_SIDECAR_LABEL,
): SidecarSpec[] {
  const implicit: SidecarSpec = {
    id: LOCAL_SIDECAR,
    baseUrl: "",
    label: localLabel,
  };
  if (!storage) return [implicit];
  let raw: unknown;
  try {
    raw = parseJson(storage.getItem("otk.sidecars") || "[]");
    if (!Array.isArray(raw)) throw new Error("Expected a saved sidecar array");
  } catch (error) {
    reportDiagnostic(report, error);
    return [implicit];
  }
  const seen = new Set([LOCAL_SIDECAR]), urls = new Set<string>();
  const remote: SidecarSpec[] = [];
  for (const [index, item] of raw.entries()) {
    try {
      if (
        !item || typeof item !== "object" ||
        typeof item.id !== "string" || !item.id || item.id.includes("/") ||
        typeof item.label !== "string" || typeof item.baseUrl !== "string" ||
        !item.baseUrl || seen.has(item.id)
      ) throw new Error("Invalid or duplicate saved sidecar");
      const baseUrl = normalizeBase(item.baseUrl);
      if (urls.has(baseUrl)) throw new Error("Duplicate saved sidecar URL");
      seen.add(item.id);
      urls.add(baseUrl);
      remote.push({
        id: item.id,
        baseUrl,
        label: item.label,
        ...(item.autoLabel === true ? { autoLabel: true as const } : {}),
      });
    } catch (error) {
      reportDiagnostic(
        report,
        new Error(`Invalid saved sidecar entry ${index}`, {
          cause: error,
        }),
      );
    }
  }
  return [implicit, ...remote];
}
export interface SidecarsOptions {
  sessionTitle?(sidecarId: string, sessionID: string): string | undefined;
  instanceProfile?(id: string, target: string): ExecutionProfile | undefined;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  connection?: ConnectionOptions;
  diagnostic?: (error: unknown) => void;
  discoveryFetch?: typeof fetch;
}
export interface SidecarsState {
  list: SidecarState[];
  discovery?: DiscoveryState;
  addition?: { url: string; label: string };
}
export interface ClientSidecars {
  state: SidecarsState;
  subscribe(listener: (state: SidecarsState) => void): () => void;
  connection(id: string): SidecarConnection;
  start(): void;
  stop(): void;
  add(value: string, label: string): Promise<string>;
  editAdd?(patch: Partial<NonNullable<SidecarsState["addition"]>>): void;
  cancelAdd?(): Promise<void>;
  remove(id: string): void;
}
export function createSidecars(
  onFrame: (id: string, frame: ServerFrame) => boolean | void,
  options: SidecarsOptions = {},
  factory: StateFactory = createState,
): ClientSidecars {
  const environment = options.connection?.environment;
  const storage = options.storage === undefined
    ? browserStorage("localStorage", environment)
    : options.storage;
  const localApiHref = options.connection?.api?.href;
  const localHostname = options.connection?.api?.hostname;
  const localLabelKey = localApiHref
    ? `${LOCAL_LABEL_PREFIX}${localApiHref}`
    : undefined;
  let lastPersistedLocal: string | null = null;
  if (storage && localLabelKey) {
    try {
      lastPersistedLocal = storage.getItem(localLabelKey);
    } catch {
      lastPersistedLocal = null;
    }
  }
  const initialLocalLabel = resolveSidecarLabel({
    urlHostname: localHostname,
    cached: readCachedLocalLabel(storage, localApiHref),
  });
  const initial = readSidecars(storage, options.diagnostic, initialLocalLabel);
  const initialSidecar = (item: SidecarSpec): SidecarState => ({
    ...item,
    status: "connecting",
    harness: "connecting",
    capabilities: [],
    instanceProfile: options.instanceProfile &&
      ((target) => options.instanceProfile!(item.id, target)),
  });
  const { state, update: setState, subscribe } = factory<SidecarsState>({
    addition: { url: "", label: "" },
    list: initial.map(initialSidecar),
  });
  const connections = new Map<string, SidecarConnection>();
  const specs = new Map(initial.map((spec) => [spec.id, spec]));
  const additions = new Map<
    string,
    { owner: Discovery; work: Promise<string> }
  >();
  let currentDiscovery: Discovery | undefined;
  let stopped = false;
  const rejected = (target: string, reason: string, next: string) => {
    const failure = discoveryFailure(target, reason, next);
    setState((draft) => {
      draft.discovery = {
        target,
        pending: false,
        steps: [{
          key: "connecting",
          label: "Connecting",
          elapsedMs: 0,
          result: {
            ...failure.feedback,
            kind: "error",
            feedback: failure.feedback,
          },
        }],
      };
    });
    return Promise.reject(failure);
  };
  const persist = () => {
    const bytes = JSON.stringify(
      [...specs.values()].filter((spec) => spec.id !== LOCAL_SIDECAR),
    );
    tryStorageOperation(
      () => storage?.setItem("otk.sidecars", bytes),
      "localStorage",
      environment,
    );
  };
  const persistLocalLabel = (entry: CachedLocalLabel | undefined) => {
    if (!localLabelKey) return;
    const serialized = entry ? JSON.stringify(entry) : "";
    if (serialized === "" && lastPersistedLocal === null) return;
    if (serialized === lastPersistedLocal) return;
    lastPersistedLocal = serialized;
    tryStorageOperation(
      () => storage?.setItem(localLabelKey, serialized),
      "localStorage",
      environment,
    );
  };
  const install = (spec: SidecarSpec) => {
    const connection = new SidecarConnection(
      spec.baseUrl,
      {
        continuity(value) {
          setState((draft) => {
            const item = draft.list.find((item) => item.id === spec.id);
            if (item) item.continuity = value;
          });
        },
        defaults(value) {
          setState((draft) => {
            const item = draft.list.find((item) => item.id === spec.id);
            if (item) item.defaults = value;
          });
        },
        status(status, error, authType, feedback) {
          setState((draft) => {
            const item = draft.list.find((item) => item.id === spec.id);
            if (item) {
              item.status = status;
              delete item.attaching;
              if (status === "connected") {
                item.connectionVersion = (item.connectionVersion ?? 0) + 1;
              }
              // Capabilities describe the backend, not transport liveness. Keep
              // feature owners (and their unsent input) mounted while reconnecting.
              item.error = error;
              item.feedback = feedback;
              if (authType !== undefined) item.authType = authType;
            }
          });
        },
        harnesses(value) {
          setState((draft) => {
            const item = draft.list.find((item) => item.id === spec.id);
            if (item) {
              if (!equalRecordContent(item.roster, value)) item.roster = value;
              const primary = instance(value)!;
              if (
                !equalRecordContent(item.capabilities, primary.capabilities)
              ) {
                item.capabilities = primary.capabilities;
              }
              item.harness = primary.status;
            }
          });
        },
        frame(frame) {
          if (frame.t === "welcome") {
            const serverName = typeof frame.sidecar?.name === "string"
              ? frame.sidecar.name.trim() || undefined
              : undefined;
            const nameConfigured = frame.sidecar?.nameConfigured === true &&
              serverName !== undefined;
            const currentSpec = specs.get(spec.id);
            let nextLabel: string | undefined;
            if (spec.id === LOCAL_SIDECAR) {
              nextLabel = resolveSidecarLabel({
                serverName,
                nameConfigured,
                urlHostname: localHostname,
              });
              if (currentSpec) currentSpec.label = nextLabel;
              persistLocalLabel(
                serverName
                  ? {
                    label: nextLabel,
                    ...(nameConfigured ? { configured: true as const } : {}),
                  }
                  : undefined,
              );
            } else if (currentSpec?.autoLabel) {
              const parsed = new URL(currentSpec.baseUrl);
              nextLabel = resolveSidecarLabel({
                serverName,
                nameConfigured,
                urlHostname: parsed.hostname,
                fallback: parsed.host,
              });
              if (nextLabel !== currentSpec.label) {
                currentSpec.label = nextLabel;
                queueMicrotask(persist);
              }
            }
            setState((draft) => {
              const item = draft.list.find((item) => item.id === spec.id);
              if (item) {
                if (nextLabel !== undefined && item.label !== nextLabel) {
                  item.label = nextLabel;
                }
                if (frame.viewAcknowledgements) item.attaching = true;
              }
            });
          }
          return onFrame(spec.id, frame);
        },
      },
      spec.id === LOCAL_SIDECAR
        ? {
          ...options.connection,
          requests: {
            ...options.connection?.requests,
            sidecarId: spec.id,
            serverLabel: () => specs.get(spec.id)?.label ?? spec.label,
            sessionTitle: (id) => options.sessionTitle?.(spec.id, id),
          },
        }
        : {
          reload: options.connection?.reload,
          autoUpgrade: options.connection?.autoUpgrade,
          afterRender: options.connection?.afterRender,
          policy: options.connection?.policy,
          // One client environment and network boundary for every server.
          environment,
          socket: options.connection?.socket,
          fetcher: options.connection?.fetcher,
          retireRequestDisclosures: options.connection
            ?.retireRequestDisclosures,
          requests: {
            reconcileStorage: options.connection?.requests?.reconcileStorage,
            sidecarId: spec.id,
            serverLabel: () => specs.get(spec.id)?.label ?? spec.label,
            sessionTitle: (id) => options.sessionTitle?.(spec.id, id),
          },
        },
    );
    connections.set(spec.id, connection);
  };
  for (const item of initial) install(item);
  return {
    state,
    subscribe,
    connection(id: string): SidecarConnection {
      const connection = connections.get(id);
      if (!connection) throw new Error("Unknown sidecar");
      return connection;
    },
    start(): void {
      if (stopped) return;
      for (const connection of connections.values()) void connection.connect();
    },
    stop(): void {
      stopped = true;
      for (const addition of additions.values()) void addition.owner.cancel();
      for (const connection of connections.values()) connection.stop();
    },
    add(value: string, label: string): Promise<string> {
      setState((draft) => {
        draft.addition = { url: value, label };
      });
      if (stopped) {
        return rejected(
          "the entered address",
          "the server collection has stopped",
          "Reload OTK before adding a server",
        );
      }
      let baseUrl: string;
      try {
        baseUrl = normalizeBase(value);
      } catch {
        return rejected(
          "the entered address",
          "it is not an HTTP(S) base URL without credentials, query or fragment",
          "Enter the other computer's OTK base URL",
        );
      }
      if ([...specs.values()].some((item) => item.baseUrl === baseUrl)) {
        return rejected(
          baseUrl,
          "this server is already added",
          "Use its existing server card",
        );
      }
      const pending = additions.get(baseUrl);
      if (pending) return pending.work;
      const base = apiBase(baseUrl);
      const http = new HttpRequests({
        base,
        fetcher: options.discoveryFetch,
        kind: (method) => bootstrapRequestMetadata[method]?.kind ?? "mutation",
      });
      const owner = createDiscovery({
        base,
        fetcher: options.discoveryFetch,
        signIn: (signal) => http.read("session", { signal }),
      });
      currentDiscovery = owner;
      const publish = () => {
        if (currentDiscovery === owner) {
          setState((draft) => {
            draft.discovery = {
              ...owner.state,
              steps: owner.state.steps.map((step) => ({ ...step })),
            };
          });
        }
      };
      const release = owner.subscribe(publish);
      const deferred = Promise.withResolvers<string>();
      // Reserve the URL and cancellation owner before publishing any step.
      additions.set(baseUrl, { owner, work: deferred.promise });
      const work = owner.start().then(async (result) => {
        if ("feedback" in result) {
          throw new FeedbackFailure(result.feedback);
        }
        if (stopped) throw new Error("Sidecar collection is stopped");
        const explicitLabel = label.trim();
        const parsed = new URL(baseUrl);
        const spec: SidecarSpec = explicitLabel
          ? { id: randomID(), baseUrl, label: explicitLabel }
          : {
            id: randomID(),
            baseUrl,
            label: resolveSidecarLabel({
              urlHostname: parsed.hostname,
              fallback: parsed.host,
            }),
            autoLabel: true,
          };
        specs.set(spec.id, spec);
        install(spec);
        setState((draft) => {
          draft.list.push(initialSidecar(spec));
        });
        queueMicrotask(persist);
        await connections.get(spec.id)?.connect(result.auth);
        return spec.id;
      }).finally(async () => {
        release();
        await http.stop();
        if (additions.get(baseUrl)?.owner === owner) {
          additions.delete(baseUrl);
        }
      });
      void work.then(deferred.resolve, deferred.reject);
      return deferred.promise;
    },
    editAdd(patch) {
      setState((draft) => {
        draft.addition = { ...draft.addition!, ...patch };
      });
    },
    async cancelAdd() {
      const owner = currentDiscovery;
      const addition = [...additions.values()].find((entry) =>
        entry.owner === owner
      );
      await owner?.cancel();
      await addition?.work.catch(() => {});
    },
    remove(id: string): void {
      if (id === LOCAL_SIDECAR) return;
      connections.get(id)?.stop();
      connections.delete(id);
      specs.delete(id);
      setState((draft) => {
        draft.list = draft.list.filter((item) => item.id !== id);
      });
      queueMicrotask(persist);
    },
  };
}
