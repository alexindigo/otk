// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl, join } from "@std/path";
import {
  config as loadConfig,
  type CoreServer,
  type DiagnosticSink,
  isCancellation,
  latestTerminal,
  type ServiceConfig,
} from "./core/mod.ts";
import { readProgramContainer, startApplication } from "./application.ts";
import {
  harnessDb,
  OpencodeV1Adapter,
  opencodeV1ReadCodecs,
  opencodeV1SessionID,
} from "@otk/harness-opencode-v1";
import { createSessionReferenceUpgrade } from "./core/features/session-ids.ts";
import { createOpencodeV2Upgrade } from "./core/features/opencode-v2-upgrade.ts";
import { StreamBuffers } from "@otk/content";
import { IndexStore } from "./core/index/store.ts";
import { DigestBridge } from "./core/digest/bridge.ts";
import { digestProgressSource } from "./core/features/digest-progress.ts";
import type { ServingDiagnostics } from "./core/diagnostics.ts";
import { diagnosticsLog } from "./core/diagnostics-log.ts";
import {
  opencodeV2ReadCodecs,
  OpencodeV2ServerAdapter,
  opencodeV2SessionID,
} from "@otk/harness-opencode-v2-server";
import {
  createDockerHarness,
  dockerPaths,
  loadContainerTemplates,
  SHIPPED_TEMPLATE,
} from "@otk/harness-opencode-docker";
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { selectStartupHarness } from "./harness-selection.ts";
import { ProgramContainerRuntime } from "./core/features/program-container-runtime.ts";
let memo: ServiceConfig | undefined;
export function config(): ServiceConfig {
  return memo ??= loadConfig({
    defaultsPath: fromFileUrl(new URL("./defaults/otk.toml", import.meta.url)),
    overlayPath: fromFileUrl(new URL("./config/otk.toml", import.meta.url)),
    env: Deno.env.toObject(),
  });
}
/** Turn detail stays in the digest store; a view lease loads it by key. */
function leaseTurnDetail(
  index: IndexStore,
  digest: DigestBridge,
  diagnostic: DiagnosticSink,
  signal = new AbortController().signal,
): void {
  index.turnLoader = (id) => {
    void digest.hydrate([id], signal, true).catch((error) => {
      if (!isCancellation(error)) {
        diagnostic("warn", "session digest", error);
      }
    });
  };
}
export async function start(
  cfg: ServiceConfig,
  diagnostics?: ServingDiagnostics,
  signal?: AbortSignal,
  diagnostic: DiagnosticSink = diagnosticsLog(cfg.log.level),
): Promise<CoreServer> {
  const env = Deno.env.toObject();
  const setting = readProgramContainer(cfg, OTHER_CONTAINER_PROGRAM);
  const templates = await loadContainerTemplates(OTHER_CONTAINER_PROGRAM, env);
  const selected = await selectStartupHarness(
    cfg.harness,
    env,
    templates,
    setting,
    signal,
  );
  const programContainers = new ProgramContainerRuntime(
    SHIPPED_TEMPLATE.name,
    templates.map((entry) => {
      if ("error" in entry) return entry;
      const { name, label, opencode, claude, network, mounts } = entry.config;
      return {
        name,
        label,
        opencode: opencode.version,
        claude: claude?.version,
        network,
        mounts,
      };
    }),
    selected.kind === "opencode-in-docker" ? selected.config.name : undefined,
  );
  if ("templateError" in selected && selected.templateError) {
    diagnostic("warn", selected.templateError);
  }
  if (selected.kind !== "opencode-v1") {
    const docker = selected.kind === "opencode-in-docker"
      ? selected.config
      : undefined;
    const native = selected.kind === "opencode-v2-server"
      ? { serviceFile: selected.file, db: harnessDb(cfg) }
      : {
        serviceFile: dockerPaths(selected.config).activeServiceFile,
        db: dockerPaths(selected.config).db,
      };
    const index = new IndexStore(diagnostics?.section);
    const digest = new DigestBridge({
      reads: opencodeV2ReadCodecs,
      // Stock and container OpenCode instances have separate native inventories.
      statePath: docker
        ? join(cfg.state.path, "container-digests", docker.instance)
        : cfg.state.path,
      provider: "opencode-v2-server",
      native: {
        serviceFile: native.serviceFile,
        db: native.db,
        requestms: cfg.harness.requestms,
        attachments: cfg.attachments,
      },
      policy: cfg.digest,
      section: diagnostics?.section,
      pressure: diagnostics?.pressure,
      admission: diagnostics?.admission,
      metadata: (entries) => {
        for (const entry of entries) {
          const current = index.getMetadata(entry.id);
          index.upsertMetadata(
            current && current.timeUpdated > entry.timeUpdated
              ? {
                ...current,
                activity: {
                  ...current.activity,
                  delivered: entry.activity?.delivered,
                },
              }
              : current
              ? {
                ...entry,
                status: current.status,
                retry: current.retry,
                attention: current.attention,
                activityAuthority: current.activityAuthority,
                activity: {
                  ...entry.activity,
                  ...current.activity,
                  ...latestTerminal(entry.activity, current.activity),
                  delivered: entry.activity?.delivered,
                },
              }
              : entry,
          );
        }
      },
      publish: ({ sessionID, revision, delta }) => {
        index.applyDigest({ id: sessionID, revision, ...delta });
      },
      unready: (keys) => {
        for (const id of keys) {
          const entry = index.get(id);
          if (entry) {
            const { turns: _turns, ...summary } = entry.digest;
            index.applyDigest({
              id,
              revision: summary.revision,
              summary: { ...summary, refreshing: true, stale: true },
              turns: { upsert: {}, remove: [] },
              deleted: entry.deleted ?? null,
            });
          }
        }
      },
      diagnostic: (error) => diagnostic("warn", "session digest", error),
    });
    leaseTurnDetail(index, digest, diagnostic, signal);
    let dispatchReportAt = 0;
    const makeInner = () =>
      new OpencodeV2ServerAdapter(
        {
          serviceFile: native.serviceFile,
          harness: cfg.harness,
          messages: cfg.messages,
          digest: cfg.digest,
          catalogs: cfg.catalogs,
          attachments: cfg.attachments,
        },
        selected.kind === "opencode-v2-server" ? selected.service : undefined,
        (error) => diagnostic("warn", "opencode V2", error),
        fetch,
        digest,
        (pressure) => {
          diagnostics?.dispatch?.(pressure);
          diagnostics?.section(
            `native:dispatch:${pressure.activeType ?? "idle"}`,
            pressure.handlerMs,
          );
          if (Date.now() - dispatchReportAt >= 10_000) {
            dispatchReportAt = Date.now();
            diagnostic("info", "native dispatch", pressure);
          }
        },
      );
    const dockerBackend = docker
      ? createDockerHarness({
        config: docker,
        statePath: cfg.state.path,
        makeInner,
        log: (level, message) => diagnostic(level, message),
        status: (status) => programContainers.setStatus(status),
      })
      : undefined;
    if (dockerBackend) programContainers.bindLifecycle(dockerBackend);
    const backend = dockerBackend ?? makeInner();
    return await startApplication(
      cfg,
      backend,
      fromFileUrl(new URL("./web/dist/", import.meta.url)),
      {
        diagnostic,
        programContainers,
        signal,
        index,
        interactive: (owner, active) => digest.interactive(owner, active),
        requested: () => digest.requested(),
        attention: (id) => digest.attention(id),
        discoveryProject: (directory, active) =>
          digest.discoveryProject(directory, active),
        sources: [digestProgressSource(digest)],
        // A docker instance has independent native state, not a takeover of
        // the host service. Nothing starts its digest before core.start().
        upgrade: docker ? undefined : async (store) => {
          try {
            await createOpencodeV2Upgrade(digest, {
              source: (value) => {
                try {
                  return opencodeV1SessionID.decode(value);
                } catch {
                  return undefined;
                }
              },
              target: opencodeV2SessionID.encode,
            }, signal)(store);
          } catch (error) {
            await digest.stop();
            throw error;
          }
        },
      },
    );
  }
  const index = new IndexStore(diagnostics?.section);
  const digest = new DigestBridge({
    reads: opencodeV1ReadCodecs,
    statePath: cfg.state.path,
    provider: "opencode-v1",
    native: {
      harness: {
        url: cfg.harness.url,
        username: cfg.harness.username,
        password: cfg.harness.password,
        db: harnessDb(cfg),
        heartbeattimeout: cfg.harness.heartbeattimeout,
        reconnectmax: cfg.harness.reconnectmax,
        requestms: cfg.harness.requestms,
      },
      index: cfg.index,
      attachments: cfg.attachments,
    },
    policy: cfg.digest,
    section: diagnostics?.section,
    pressure: diagnostics?.pressure,
    admission: diagnostics?.admission,
    metadata: (entries) => {
      for (const entry of entries) {
        const current = index.get(entry.id);
        index.upsertMetadata(
          current
            ? {
              ...entry,
              status: current.status,
              retry: current.retry,
              attention: current.attention,
              activityAuthority: current.activityAuthority,
              activity: {
                ...entry.activity,
                ...current.activity,
                ...latestTerminal(entry.activity, current.activity),
                delivered: entry.activity?.delivered,
              },
            }
            : entry,
        );
      }
    },
    publish: ({ sessionID, revision, delta }) => {
      const wasDeleted = !!index.get(sessionID)?.deleted;
      if (index.applyDigest({ id: sessionID, revision, ...delta })) {
        if (delta.deleted) backend.retireSession(sessionID);
        else if (wasDeleted) backend.restoreSession(sessionID);
      }
    },
    unready: (ids) => {
      for (const id of ids) {
        const entry = index.get(id);
        if (entry) {
          const { turns: _turns, ...summary } = entry.digest;
          index.applyDigest({
            id,
            revision: entry.digest.revision,
            summary: { ...summary, refreshing: true, stale: true },
            turns: { upsert: {}, remove: [] },
            deleted: entry.deleted ?? null,
          });
        }
      }
    },
    diagnostic: (error) => diagnostic("warn", "session digest", error),
  });
  leaseTurnDetail(index, digest, diagnostic, signal);
  const backend = new OpencodeV1Adapter(
    cfg,
    new StreamBuffers(),
    fetch,
    digest,
    diagnostic,
  );
  return await startApplication(
    cfg,
    backend,
    fromFileUrl(new URL("./web/dist/", import.meta.url)),
    {
      programContainers,
      upgrade: createSessionReferenceUpgrade(opencodeV1SessionID.legacy),
      index,
      interactive: (owner, active) => digest.interactive(owner, active),
      requested: () => digest.requested(),
      attention: (sessionID) => digest.attention(sessionID),
      discoveryProject: (directory, active) =>
        digest.discoveryProject(directory, active),
      diagnostics: diagnostics?.section,
      diagnostic,
      signal,
      sources: [digestProgressSource(digest)],
    },
  );
}
if (import.meta.main) {
  const lifetime = new AbortController();
  let app: CoreServer | undefined;
  let stopping: Promise<void> | undefined;
  let diagnostic = diagnosticsLog("info");
  const fail = (error: unknown) => {
    diagnostic("warn", "OTK", error);
    Deno.exitCode = 1;
  };
  const stop = () => {
    lifetime.abort();
    if (app) {
      stopping ??= app.stop();
      void stopping.catch(fail);
    }
  };
  Deno.addSignalListener("SIGTERM", stop);
  Deno.addSignalListener("SIGINT", stop);
  try {
    const cfg = config();
    diagnostic = diagnosticsLog(cfg.log.level);
    app = await start(cfg, undefined, lifetime.signal, diagnostic);
    const roots = cfg.images.roots;
    diagnostic(
      "info",
      roots.length
        ? `inline images: allowed roots ${JSON.stringify(roots)}`
        : "inline images: no allowed roots",
    );
    if (lifetime.signal.aborted) stop();
    await app.server.finished;
    await stopping;
  } catch (error) {
    if (!isCancellation(error)) fail(error);
  } finally {
    Deno.removeSignalListener("SIGTERM", stop);
    Deno.removeSignalListener("SIGINT", stop);
  }
}
