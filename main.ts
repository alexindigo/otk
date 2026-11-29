// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl } from "@std/path";
import type { SessionIndexView } from "@otk/harness";
import {
  config as loadConfig,
  type CoreServer,
  type DiagnosticSink,
  InstanceRegistry,
  isCancellation,
  latestTerminal,
  type ServiceConfig,
} from "./core/mod.ts";
import { readProgramContainer, startApplication } from "./application.ts";
import {
  OpencodeV1Adapter,
  opencodeV1ReadCodecs,
  opencodeV1SessionID,
} from "@otk/harness-opencode-v1";
import { createOpencodeV1Upgrade } from "./core/features/session-ids.ts";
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
  loadContainerTemplates,
  SHIPPED_TEMPLATE,
} from "@otk/harness-opencode-docker";
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { describeInstance, selectStartupHarness } from "./harness-selection.ts";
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
  if ("templateError" in selected && selected.templateError) {
    diagnostic("warn", selected.templateError);
  }
  const instance = describeInstance(cfg, selected, env);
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
    instance.kind === "opencode-in-docker" ? instance.docker.name : undefined,
  );
  if (instance.kind !== "opencode-v1") {
    const { native } = instance;
    const docker = instance.kind === "opencode-in-docker"
      ? instance.docker
      : undefined;
    const index = new IndexStore(diagnostics?.section);
    let published: SessionIndexView;
    const digest = new DigestBridge({
      reads: opencodeV2ReadCodecs,
      statePath: instance.digestStatePath,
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
          const current = published.getMetadata(entry.id);
          published.upsertMetadata(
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
        published.applyDigest({ id: sessionID, revision, ...delta });
      },
      unready: (keys) => {
        for (const id of keys) {
          const entry = published.get(id);
          if (entry) {
            const { turns: _turns, ...summary } = entry.digest;
            published.applyDigest({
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
        "initialService" in native ? native.initialService : undefined,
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
    const instances = new InstanceRegistry(
      instance,
      dockerBackend ?? makeInner(),
    );
    return await startApplication(
      cfg,
      instances,
      fromFileUrl(new URL("./web/dist/", import.meta.url)),
      {
        diagnostic,
        programContainers,
        signal,
        index,
        bindDigestIndex: (view) => published = view,
        interactive: (owner, active) => digest.interactive(owner, active),
        requested: () => digest.requested(),
        attention: (id) => digest.attention(id),
        discoveryProject: (directory, active) =>
          digest.discoveryProject(directory, active),
        sources: [digestProgressSource(digest)],
        // A docker instance has independent native state, not a takeover of
        // the host service. Nothing starts its digest before core.start().
        upgrades: instance.upgradeOwner === null
          ? []
          : [createOpencodeV2Upgrade(digest, {
            source: (value) => {
              try {
                return opencodeV1SessionID.decode(value);
              } catch {
                return undefined;
              }
            },
            target: opencodeV2SessionID.encode,
          }, signal)],
      },
    );
  }
  const index = new IndexStore(diagnostics?.section);
  let published: SessionIndexView;
  const digest = new DigestBridge({
    reads: opencodeV1ReadCodecs,
    statePath: instance.digestStatePath,
    provider: "opencode-v1",
    native: {
      harness: instance.native,
      index: cfg.index,
      attachments: cfg.attachments,
    },
    policy: cfg.digest,
    section: diagnostics?.section,
    pressure: diagnostics?.pressure,
    admission: diagnostics?.admission,
    metadata: (entries) => {
      for (const entry of entries) {
        const current = published.get(entry.id);
        published.upsertMetadata(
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
      const wasDeleted = !!published.get(sessionID)?.deleted;
      if (published.applyDigest({ id: sessionID, revision, ...delta })) {
        if (delta.deleted) backend.retireSession(sessionID);
        else if (wasDeleted) backend.restoreSession(sessionID);
      }
    },
    unready: (ids) => {
      for (const id of ids) {
        const entry = published.get(id);
        if (entry) {
          const { turns: _turns, ...summary } = entry.digest;
          published.applyDigest({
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
    { ...cfg, harness: instance.native },
    new StreamBuffers(),
    fetch,
    digest,
    diagnostic,
  );
  return await startApplication(
    cfg,
    new InstanceRegistry(instance, backend),
    fromFileUrl(new URL("./web/dist/", import.meta.url)),
    {
      programContainers,
      upgrades: [createOpencodeV1Upgrade(opencodeV1SessionID.legacy)],
      index,
      bindDigestIndex: (view) => published = view,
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
