// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl, isAbsolute } from "@std/path";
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
import { TranscriptPublication } from "./core/transcript-publication.ts";
import { IndexStore } from "./core/index/store.ts";
import { InstanceDigest } from "./core/digest/runtime.ts";
import type { ServingDiagnostics } from "./core/diagnostics.ts";
import { diagnosticsLog } from "./core/diagnostics-log.ts";
import {
  type ClaudeExternalRuntime,
  opencodeV2ReadCodecs,
  OpencodeV2ServerAdapter,
  opencodeV2SessionID,
} from "@otk/harness-opencode-v2-server";
import { hostClaudeStatus } from "./core/features/host-claude-status.ts";
import {
  bindLegacyOther,
  createDockerHarness,
  createDockerProfile,
  type DockerProfile,
  legacyDockerProfile,
  legacyOtherCustody,
  loadContainerTemplates,
  recordedDockerConfig,
  recordedDockerProfiles,
  resolveDockerConfig,
  SHIPPED_TEMPLATE,
} from "@otk/harness-opencode-docker";
import {
  type ExecutionScope,
  OTHER_CONTAINER_PROGRAM,
  type SigningScope,
} from "@otk/protocol";
import type { SigningBroker } from "./core/features/signing-broker.ts";
import {
  installSigning,
  renderGitSigningWrapper,
  signingProcessOwner,
} from "@otk/signing";
import {
  describeContainer,
  describeInstance,
  type InstanceDescriptor,
  selectHarness,
} from "./harness-selection.ts";
import { ProgramContainerRuntime } from "./core/features/program-container-runtime.ts";
import { operationDiagnostic } from "./core/requests/failures.ts";
import {
  startupDigestIdle,
  type StartupPhase,
  startupPhases,
} from "./core/startup-phases.ts";

export function profileSigningScope(
  owner: DockerProfile["owner"],
): SigningScope {
  return owner.kind === "other"
    ? { kind: "program", id: OTHER_CONTAINER_PROGRAM }
    : owner;
}

async function startHostSigning(
  broker: SigningBroker,
  home: string | undefined,
  uid: number,
  diagnostic: DiagnosticSink,
) {
  if (!home || !isAbsolute(home)) return;
  try {
    await broker.open({
      directory: await installSigning(home, "host", uid),
      required: true,
    });
  } catch (cause) {
    operationDiagnostic(diagnostic, "signing.host", crypto.randomUUID(), cause);
  }
}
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
  phase?: StartupPhase,
): Promise<CoreServer> {
  const env = Deno.env.toObject();
  const templates = await loadContainerTemplates(env);
  phase?.("templates-loaded");
  const selected = await selectHarness(cfg.harness, env, signal);
  phase?.("harness-selected");
  const instance = describeInstance(cfg, selected, env);
  const index = new IndexStore(diagnostics?.section);
  let instances: InstanceRegistry<InstanceDescriptor>;
  let signing: SigningBroker;
  let signingUid: number;
  function bindProfile(profile: DockerProfile) {
    const descriptor = describeContainer(cfg.state.path, profile, env);
    const { digest, makeInner, transcript } = v2(descriptor);
    const lifecycle = createDockerHarness({
      config: descriptor.docker,
      statePath: cfg.state.path,
      attachOnly: true,
      makeInner,
      loadTemplates: () => loadContainerTemplates(env),
      templateStatus(update) {
        programContainers.publishTemplateStatus(
          descriptor.id,
          !update
            ? {}
            : "error" in update
            ? { templateError: update.error }
            : { templateChanged: update.changes },
        );
      },
      signing: {
        wrapper: renderGitSigningWrapper("container"),
        hasKey() {
          return signing.hasKey(profileSigningScope(profile.owner));
        },
        async open({ home, ...placement }) {
          return signing.open({
            ...placement,
            directory: await installSigning(home, "container", signingUid),
          });
        },
      },
      log: (level, message) => diagnostic(level, message),
      status: (status, cause) =>
        programContainers.publishStatus(descriptor.id, status, cause),
    });
    const scope: ExecutionScope = profile.owner.kind === "other"
      ? { kind: "other", id: OTHER_CONTAINER_PROGRAM }
      : profile.owner;
    return programContainers.add({
      instance: instances.add(descriptor, lifecycle, digest, transcript),
      lifecycle,
      scope,
      generation: profile.generation,
      template: profile.templateSnapshot.name,
      templateLabel: profile.templateSnapshot.label,
    });
  }
  const programContainers: ProgramContainerRuntime =
    new ProgramContainerRuntime(
      SHIPPED_TEMPLATE.name,
      templates.map((entry) => {
        if ("error" in entry) return entry;
        const { name, label, opencode, claude, network, mounts } =
          entry.template;
        return {
          name,
          label,
          opencode: opencode.version,
          claude: claude?.version,
          network,
          mounts,
        };
      }),
      undefined,
      async ({ scope, template }, generation, signal) => {
        const choice = templates.find((entry) => entry.name === template);
        if (!choice || "error" in choice) {
          throw new Error(
            choice
              ? `Container template ${template}: ${choice.error}`
              : `Container template ${template} not found`,
          );
        }
        const profile = await createDockerProfile(
          choice.template,
          scope,
          generation,
          cfg.state.path,
          env,
        );
        signal.throwIfAborted();
        return bindProfile(profile);
      },
      diagnostic,
    );
  function v2(instance: Exclude<InstanceDescriptor, { kind: "opencode-v1" }>) {
    const { native } = instance;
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
    if (instance.id === "host" && phase) {
      const stopProgress = digest.bridge.observeProgress(
        function progress(values) {
          if (!startupDigestIdle(values)) return;
          phase?.("digest-first-idle-sample");
          stopProgress();
        },
      );
    }
    let dispatchReportAt = 0;
    const transcript = new TranscriptPublication(cfg.messages);
    const makeInner = (_paths?: unknown, claude?: ClaudeExternalRuntime) =>
      new OpencodeV2ServerAdapter(
        {
          serviceFile: native.serviceFile,
          harness: cfg.harness,
          messages: cfg.messages,
          digest: cfg.digest,
          catalogs: cfg.catalogs,
          attachments: cfg.attachments,
          claude: claude ?? { status: hostClaudeStatus },
        },
        transcript,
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
        descriptorPhase(instance.id),
      );
    return { digest, makeInner, transcript };
  }
  function descriptorPhase(id: string): StartupPhase | undefined {
    return id === "host" ? phase : undefined;
  }
  const upgrades = instance.kind === "opencode-v1"
    ? (() => {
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
      const transcript = new TranscriptPublication(cfg.messages);
      const backend = new OpencodeV1Adapter(
        { ...cfg, harness: instance.native },
        transcript,
        fetch,
        digest.bridge,
        diagnostic,
      );
      instances = new InstanceRegistry<InstanceDescriptor>(
        instance,
        backend,
        digest,
        true,
        transcript,
      );
      return [createOpencodeV1Upgrade(opencodeV1SessionID.legacy)];
    })()
    : (() => {
      const { digest, makeInner, transcript } = v2(instance);
      instances = new InstanceRegistry<InstanceDescriptor>(
        instance,
        makeInner(),
        digest,
        true,
        transcript,
      );
      return [createOpencodeV2Upgrade(digest.bridge, {
        source: (value) => {
          try {
            return opencodeV1SessionID.decode(value);
          } catch {
            return undefined;
          }
        },
        target: opencodeV2SessionID.encode,
      }, signal)];
    })();
  const invalid = (id: string, cause: unknown) =>
    operationDiagnostic(
      diagnostic,
      `instance.discover (${id})`,
      crypto.randomUUID(),
      cause,
    );
  const recorded: DockerProfile[] = await recordedDockerProfiles(
    cfg.state.path,
    env,
    invalid,
  ).catch((error) => {
    invalid("profiles", error);
    return [];
  });
  try {
    const custody = await legacyOtherCustody(cfg.state.path, env);
    if (custody === "owned") {
      const legacy = await recordedDockerConfig(OTHER_CONTAINER_PROGRAM, env);
      if (legacy) recorded.push(legacyDockerProfile(legacy));
      else {
        const setting = readProgramContainer(cfg, OTHER_CONTAINER_PROGRAM);
        const choice = templates.find(({ name }) =>
          name === (setting?.template ?? SHIPPED_TEMPLATE.name)
        );
        if (choice && "template" in choice) {
          recorded.push(
            legacyDockerProfile(
              resolveDockerConfig(
                choice.template,
                OTHER_CONTAINER_PROGRAM,
                env,
              ),
            ),
          );
        } else {
          programContainers.legacyNeedsRecovery(
            new Error(
              "No verified legacy Other launch snapshot or usable template",
            ),
          );
        }
      }
    } else if (custody === "unbound") {
      programContainers.legacyNeedsRecovery(
        new Error("Legacy Other does not have a verified OTK state binding"),
      );
    }
  } catch (error) {
    programContainers.legacyNeedsRecovery(error);
  }
  for (const profile of recorded) {
    try {
      bindProfile(profile);
    } catch (error) {
      invalid(profile.key, error);
    }
  }
  programContainers.projectLegacyFailure(instances!);
  phase?.("instances-discovered");
  return await startApplication(
    cfg,
    instances!,
    fromFileUrl(new URL("./web/dist/", import.meta.url)),
    {
      programContainers,
      upgrades,
      index,
      diagnostics: diagnostics?.section,
      diagnostic,
      signal,
      phase,
      async signingBroker(broker) {
        signing = broker;
        signingUid = await signingProcessOwner(cfg.state.path);
        await startHostSigning(broker, env.HOME, signingUid, diagnostic);
      },
    },
  );
}
if (import.meta.main && Deno.args[0] === "bind-legacy-other") {
  try {
    if (Deno.args.length !== 2) {
      throw new Error("Usage: otk bind-legacy-other <absolute-state-dir>");
    }
    await bindLegacyOther(Deno.args[1], Deno.env.toObject());
    console.info("Legacy Other is bound to the requested OTK state directory.");
  } catch (cause) {
    operationDiagnostic(
      diagnosticsLog("info"),
      "instance.bind-legacy-other",
      crypto.randomUUID(),
      cause,
    );
    Deno.exitCode = 1;
  }
} else if (import.meta.main) {
  const lifetime = new AbortController();
  let app: CoreServer | undefined;
  let stopping: Promise<void> | undefined;
  let diagnostic = diagnosticsLog("info");
  const phase = startupPhases((...args) => diagnostic(...args));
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
    phase("config-loaded");
    app = await start(cfg, undefined, lifetime.signal, diagnostic, phase);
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
