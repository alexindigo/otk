// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestPolicy } from "@otk/harness";
import type {
  AttachmentPolicy,
  ClientRequestPolicy,
  HydrationSettings,
  LogLevel,
  MessagePolicy,
  RequestPolicy,
} from "@otk/protocol";
export type LeafType = "string" | "int" | "float" | "bool" | "list";
export type Schema = { [node: string]: LeafType | Schema };
export const SERVICE_SCHEMA: Schema = {
  log: { level: "string" },
  server: { host: "string", port: "int", name: "string", origins: "list" },
  auth: {
    type: "string",
    username: "string",
    password: "string",
    secretkey: "string",
    totpkey: "string",
    sessionexpirydays: "int",
    cookiename: "string",
    cookiesamesite: "string",
  },
  state: { path: "string" },
  storage: { busyms: "int" },
  adapters: { override: "bool", enabled: "list" },
  rag: { url: "string" },
  harness: {
    type: "string",
    url: "string",
    modelcatalogurl: "string",
    username: "string",
    password: "string",
    db: "string",
    heartbeattimeout: "int",
    reconnectmax: "int",
    requestms: "int",
  },
  requests: {
    windowms: "int",
    retentionms: "int",
    maxpending: "int",
    inputbytes: "int",
    resultbytes: "int",
    resumebatch: "int",
    sweepbatch: "int",
    livenessms: "int",
    stoppingms: "int",
  },
  connection: {
    helloms: "int",
    pingms: "int",
    silencems: "int",
    httpms: "int",
    retrybase: "int",
    retrymax: "int",
  },
  index: { days: "int" },
  catalogs: { concurrency: "int", statconcurrency: "int", pending: "int" },
  attachments: { concurrency: "int", maxrefs: "int", maxbytes: "int" },
  images: {
    roots: "list",
    maxbytes: "int",
    maxpixels: "int",
    concurrency: "int",
  },
  messages: {
    bridgepages: "int",
    prefetchms: "int",
    prefetchbytes: "int",
    coolms: "int",
    preloadms: "int",
    concurrency: "int",
    replayops: "int",
    replaybytes: "int",
    recoveryconcurrency: "int",
    recoverypending: "int",
    retryms: "int",
  },
  digest: {
    idlems: "int",
    parallel: "int",
    background: "bool",
    batch: "int",
    slicems: "int",
    cpu: "float",
    memoryreserve: "int",
    maxpending: "int",
    publishrows: "int",
    retryms: "int",
    busyms: "int",
  },
  hydration: {
    recentSessionsPerProject: "int",
    tasksPageSize: "int",
  },
};
export interface ServiceConfig {
  log: { level: LogLevel };
  server: { host: string; port: number; name: string; origins: string[] };
  auth: {
    type: string;
    username: string;
    password: string;
    secretkey: string;
    totpkey: string;
    sessionexpirydays: number;
    cookiename: string;
    cookiesamesite: string;
  };
  state: { path: string };
  storage: { busyms: number };
  adapters: { override: boolean; enabled: string[] };
  rag: { url: string };
  harness: {
    type: string;
    url: string;
    modelcatalogurl: string;
    username: string;
    password: string;
    db: string;
    heartbeattimeout: number;
    reconnectmax: number;
    requestms: number;
  };
  requests: RequestPolicy;
  connection: {
    helloms: number;
    pingms: number;
    silencems: number;
    httpms: number;
    retrybase: number;
    retrymax: number;
  };
  index: { days: number };
  catalogs: { concurrency: number; statconcurrency: number; pending: number };
  attachments: AttachmentPolicy;
  images: {
    roots: string[];
    maxbytes: number;
    maxpixels: number;
    concurrency: number;
  };
  digest: DigestPolicy;
  messages: MessagePolicy;
  hydration: HydrationSettings;
}
export interface ResolvedServerName {
  /** Server display name (explicit config or OS hostname fallback), if available. */
  readonly name?: string;
  /** True only when `[server].name` / `OTK_SERVER_NAME` was explicitly set. */
  readonly configured: boolean;
}

/** Single server-side authority for the display name advertised in `welcome.sidecar`. */
export function resolveServerName(
  configured: string | undefined,
  hostname: () => string | undefined = () => Deno.hostname(),
): ResolvedServerName {
  const explicit = configured?.trim();
  if (explicit) return { name: explicit, configured: true };
  let host: string | undefined;
  try {
    host = hostname()?.trim();
  } catch {
    host = undefined;
  }
  if (host) return { name: host, configured: false };
  return { configured: false };
}

/** Explicit safe subset; never serialize the service config into welcome/HTTP. */
export function clientRequestPolicy(
  cfg: Pick<ServiceConfig, "requests" | "connection">,
): ClientRequestPolicy {
  const { livenessms, stoppingms, resumebatch, maxpending, inputbytes } =
    cfg.requests;
  const { httpms, pingms, silencems, retrybase, retrymax } = cfg.connection;
  return {
    livenessms,
    stoppingms,
    resumebatch,
    maxpending,
    inputbytes,
    httpms,
    pingms,
    silencems,
    retrybase,
    retrymax,
  };
}
