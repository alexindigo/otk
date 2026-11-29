// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import { type OtkDb, type Prefs, Requests } from "@otk/store";
import {
  type DiagnosticSink,
  type Preferences,
  StoppedError,
} from "@otk/protocol";
import { AuthState } from "./auth/state.ts";
import type { ServiceConfig } from "./config/schema.ts";
import { IndexStore } from "./index/store.ts";
import { Connections } from "./ws/connections.ts";
import type { ConnectionRequests, FrameSource } from "./ws/connections.ts";
import type { RpcRegistry } from "./ws/registry.ts";
import { bind } from "./http/server.ts";
import { servedBuild } from "./http/served-build.ts";
import { diagnosticsLog } from "./diagnostics-log.ts";
import type { SectionObserver } from "./diagnostics.ts";
import { RequestCoordinator } from "./requests/coordinator.ts";
import { BootstrapRequests } from "./http/bootstrap.ts";
import { clientRequestPolicy } from "./config/schema.ts";
import { StorageFeature } from "./features/storage.ts";
import { StorageRequests } from "./requests/storage.ts";
import type { TerminalSockets } from "./terminals/mux.ts";
import type { InlineImages } from "./files/inline-images.ts";

export interface CoreOptions {
  cfg: ServiceConfig;
  backend: Harness;
  store: OtkDb;
  prefs: Prefs<Preferences>;
  rpc: RpcRegistry;
  staticRoot: string;
  index?: IndexStore;
  sources?: readonly FrameSource[];
  projectOrder?: ConnectionRequests["projectOrder"];
  programs?: ConnectionRequests["programs"];
  diagnostics?: SectionObserver;
  diagnostic?: DiagnosticSink;
  signal?: AbortSignal;
  requested?: () => void;
  terminals?: TerminalSockets;
  inlineImages?: InlineImages;
}
export interface CoreServer {
  server: Deno.HttpServer<Deno.NetAddr>;
  backend: Harness;
  index: IndexStore;
  connections: Connections;
  requests: RequestCoordinator;
  stop(): Promise<void>;
}
/** Bind the backend to the same authoritative index and live transport. */
function startBackend(
  backend: Harness,
  index: IndexStore,
  connections: Connections,
  sources: readonly import("./ws/connections.ts").FrameSource[] = [],
): Promise<void> {
  let authoritySupplied = false;
  return backend.core.start({
    index,
    retainedSessions: sources.flatMap((source) => source.retained?.() ?? []),
    error: (value) => connections.broadcast({ t: "error", ...value }),
    capabilitiesChanged: () => connections.publishHarness(),
    connection: (state) => {
      if (state !== "connected") index.projectAuthority("stale");
      connections.connection(state);
    },
    projectAuthority: (value) => {
      authoritySupplied = true;
      index.projectAuthority(value);
    },
    projectSeeds: (values) => index.projectSeeds(values),
    projectMetadata: (project, source) =>
      index.projectMetadata(project, source),
    indexReset: (entries) => index.resetMetadata(entries),
    indexUpsert: (entry) => index.upsertMetadata(entry),
    indexRemove: (id) => index.remove(id),
    content: (id, event, clock) => connections.content(id, event, clock),
    bootstrapComplete: () => {
      if (!authoritySupplied) index.projectAuthority("current");
      connections.broadcast({ t: "bootstrap.complete" });
    },
    invalidate: (value) =>
      connections.broadcast({ t: "transcript.invalidated", ...value }),
  });
}
/** Application composition supplies a backend, registrations, store and assets. */
export async function startCore(options: CoreOptions): Promise<CoreServer> {
  const { cfg, backend, store, prefs, rpc, staticRoot } = options;
  const diagnostic = options.diagnostic ?? diagnosticsLog(cfg.log.level);
  const index = options.index ?? new IndexStore();
  const requests = new RequestCoordinator({
    registry: rpc,
    receipts: new StorageRequests(new Requests(store)),
    policy: cfg.requests,
    diagnostic: (id, cause) => diagnostic("warn", `request ${id}`, cause),
  });
  const sources = [
    ...options.sources ?? [],
    new StorageFeature(
      store.availability,
      cfg.requests.livenessms,
      () => {
        // These facts reached the index before a store-backed observer failed.
        // Replay its ordinary projection boundary without inventing inventory.
        index.resetMetadata(
          index.snapshotEntries().map(({ digest: _digest, ...metadata }) =>
            metadata
          ),
        );
      },
      () => requests.storageRecovered(),
    ),
  ];
  let bootstrap: BootstrapRequests | undefined;
  let maintenance: ReturnType<typeof setInterval> | undefined;
  let connections: Connections | undefined,
    server: Deno.HttpServer<Deno.NetAddr> | undefined;
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> =>
    stopping ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      clearInterval(maintenance);
      const attempt = async (release: () => unknown) => {
        try {
          await release();
        } catch (error) {
          errors.push(error);
        }
      };
      if (connections) await attempt(() => connections!.close());
      else {for (const source of sources) {
          await attempt(() => source.close?.());
        }}
      await attempt(() => requests.stop());
      if (bootstrap) await attempt(() => bootstrap!.stop());
      await attempt(() => backend.core.stop());
      if (server) await attempt(() => server!.shutdown());
      await attempt(() => store.close());
      if (errors.length) {
        throw new AggregateError(errors, "Service cleanup failed");
      }
    });
  const cancelled = () => {
    void stop().catch(() => {});
  };
  const check = () => {
    if (options.signal?.aborted) {
      throw new StoppedError("Service startup stopped");
    }
  };
  options.signal?.addEventListener("abort", cancelled, { once: true });
  try {
    const identity = {
      build: await servedBuild(staticRoot),
      instance: crypto.randomUUID(),
    };
    check();
    const listener = bind(cfg, undefined, diagnostic, options.requested);
    server = listener.server;
    const auth = new AuthState(cfg, server.addr.port);
    const transport = connections = new Connections(
      backend,
      index,
      cfg.harness.url,
      prefs,
      rpc,
      cfg.messages,
      {
        coordinator: requests,
        server: identity,
        identity: () => cfg.auth.username.toLowerCase() || "local",
        policy: clientRequestPolicy(cfg),
        helloms: cfg.connection.helloms,
        attachments: cfg.attachments,
        requested: options.requested,
        projectOrder: options.projectOrder,
        programs: options.programs,
      },
      sources,
      options.diagnostics,
    );
    await startBackend(backend, index, transport, sources);
    check();
    await requests.start();
    check();
    bootstrap = new BootstrapRequests({
      cfg,
      auth,
      backend,
      store,
      window: () => requests.window(),
      diagnostic: (id, cause) =>
        diagnostic("warn", `bootstrap request ${id}`, cause),
    });
    await bootstrap.start();
    check();
    maintenance = setInterval(
      () => {
        try {
          requests.maintenance();
        } catch (error) {
          diagnostic("warn", "request maintenance", error);
        }
      },
      cfg.requests.livenessms,
    );
    await listener.handle({
      cfg,
      auth,
      bootstrap,
      backend,
      connections: transport,
      staticRoot,
      ...identity,
      terminals: options.terminals,
      inlineImages: options.inlineImages,
    });
    check();
    return {
      server,
      backend,
      index,
      connections: transport,
      requests,
      stop,
    };
  } catch (error) {
    try {
      await stop();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Service startup and cleanup failed",
        { cause: error },
      );
    }
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancelled);
  }
}
