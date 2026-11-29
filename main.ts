// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl } from "@std/path";
import {
  config as loadConfig,
  type CoreServer,
  type DiagnosticSink,
  InstanceRegistry,
  isCancellation,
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
import { InstanceDigest } from "./core/digest/runtime.ts";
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
    const digest = new InstanceDigest(
      instance,
      {
        reads: opencodeV2ReadCodecs,
        provider: "opencode-v2-server",
        native: {
          serviceFile: native.serviceFile,
          db: native.db,
          requestms: cfg.harness.requestms,
          attachments: cfg.attachments,
        },
        policy: cfg.digest,
        keepNewerMetadata: true,
      },
      diagnostic,
      diagnostics,
    );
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
        (error) => diagnostic("warn", `opencode V2 (${instance.id})`, error),
        fetch,
        digest.bridge,
        (pressure) => {
          diagnostics?.dispatch?.(pressure, instance.id);
          diagnostics?.section(
            `native:dispatch:${pressure.activeType ?? "idle"}`,
            pressure.handlerMs,
          );
          if (Date.now() - dispatchReportAt >= 10_000) {
            dispatchReportAt = Date.now();
            diagnostic("info", `native dispatch (${instance.id})`, pressure);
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
      digest,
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
        // A docker instance has independent native state, not a takeover of
        // the host service. Nothing starts its digest before core.start().
        upgrades: instance.upgradeOwner === null
          ? []
          : [createOpencodeV2Upgrade(digest.bridge, {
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
  const digest = new InstanceDigest(
    instance,
    {
      reads: opencodeV1ReadCodecs,
      provider: "opencode-v1",
      native: {
        harness: instance.native,
        index: cfg.index,
        attachments: cfg.attachments,
      },
      policy: cfg.digest,
      deletionChanged: (id, deleted) => {
        if (deleted) backend.retireSession(id);
        else backend.restoreSession(id);
      },
    },
    diagnostic,
    diagnostics,
  );
  const backend = new OpencodeV1Adapter(
    { ...cfg, harness: instance.native },
    new StreamBuffers(),
    fetch,
    digest.bridge,
    diagnostic,
  );
  return await startApplication(
    cfg,
    new InstanceRegistry(instance, backend, digest),
    fromFileUrl(new URL("./web/dist/", import.meta.url)),
    {
      programContainers,
      upgrades: [createOpencodeV1Upgrade(opencodeV1SessionID.legacy)],
      index,
      diagnostics: diagnostics?.section,
      diagnostic,
      signal,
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
