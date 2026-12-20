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
import {
  type PlaceEpochsStore,
  type ProfileInstancesStore,
  readProgramContainer,
  readStartupPathMaterializations,
  startApplication,
} from "./application.ts";
import { registration as containerAdapter } from "@otk/harness-antigravity-acp";
import type { EnvironmentView, InstanceID, SessionCodes } from "@otk/contract";
import { hostEnvironmentFiles } from "./core/files/environment.ts";
import { hostContractAdapter } from "./core/reports/host.ts";
import { hostedAdmission } from "./core/reports/admission.ts";
import {
  indexBackground as v1BackgroundIndex,
  OpencodeV1Adapter,
  opencodeV1ReadCodecs,
  opencodeV1SessionID,
} from "@otk/harness-opencode-v1";
import { createOpencodeV1Upgrade } from "./core/features/session-ids.ts";
import { createOpencodeV2Upgrade } from "./core/features/opencode-v2-upgrade.ts";
import { TranscriptPublication } from "./core/transcript-publication.ts";
import { IndexStore } from "./core/index/store.ts";
import { InstanceDigest } from "./core/digest/runtime.ts";
import { v2DigestBinding } from "./core/digest/providers.ts";
import type { ServingDiagnostics } from "./core/diagnostics.ts";
import { diagnosticsLog } from "./core/diagnostics-log.ts";
import {
  opencodeV2SessionID,
  registration as v2Registration,
} from "@otk/harness-opencode-v2-server";
import {
  hostExternalTools,
  placeToolSignIns,
} from "./core/features/host-claude-status.ts";
import {
  applyPathOverrides,
  bindLegacyOther,
  containerPathKey,
  containerTemplatePaths,
  createDockerHarness,
  createMaterializedDockerProfile,
  dockerConfigForProfile,
  type DockerProfile,
  editPathOverrides,
  effectiveContainerPaths,
  legacyDockerProfile,
  legacyOtherCustody,
  loadContainerTemplates,
  type LoadedContainerTemplate,
  mergePathOverrides,
  protectedContainerPaths,
  recordedDockerConfig,
  recordedDockerProfiles,
  resolveDockerConfig,
  SHIPPED_TEMPLATE,
  TemplatePathEditError,
  validateContainerPaths,
  writeTemplatePaths,
} from "@otk/containers";
import {
  type ExecutionScope,
  instanceLabel,
  OperationFailure,
  OTHER_CONTAINER_PROGRAM,
  type ProgramTemplate,
} from "@otk/protocol";
import type { SigningBroker } from "./core/features/signing-broker.ts";
import {
  installSigning,
  renderGitSigningWrapper,
  signingProcessOwner,
  signingWrapperVersion,
} from "@otk/signing";
import { AgoraRagAdapter } from "@otk/rag-agora";
import { resolveRagSession } from "./core/features/rag.ts";
import {
  describeContainer,
  describeInstance,
  type InstanceDescriptor,
  selectHarness,
} from "./harness-selection.ts";
import {
  type ContainerPathsPort,
  ProgramContainerRuntime,
} from "./core/features/program-container-runtime.ts";
import { operationDiagnostic } from "./core/requests/failures.ts";
import {
  startupDigestIdle,
  type StartupPhase,
  startupPhases,
  startupSlices,
} from "./core/startup-phases.ts";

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

export function configuredRag(
  url: string,
  diagnostic: DiagnosticSink,
): AgoraRagAdapter | undefined {
  if (!url.trim()) return;
  try {
    return new AgoraRagAdapter({ baseUrl: url.trim() });
  } catch {
    diagnostic(
      "warn",
      "Knowledge search is unconfigured: [rag] url (OTK_RAG_URL) must be an HTTP(S) base URL without credentials, query or fragment.",
    );
  }
}

function programTemplate(entry: LoadedContainerTemplate): ProgramTemplate {
  if ("error" in entry) return entry;
  const {
    template: { name, label, opencode, claude, network, mounts },
    ...editor
  } = entry;
  return {
    ...editor,
    name,
    label,
    opencode: opencode.version,
    claude: claude?.version,
    network,
    mounts,
  };
}

function pathEditFailure(error: unknown) {
  return new OperationFailure(
    "rejected",
    error instanceof TemplatePathEditError ? error.code : "invalid-path",
    error,
    {
      reason: error instanceof Error
        ? error.message
        : "Cannot save container paths",
    },
  );
}
export async function start(
  cfg: ServiceConfig,
  diagnostics?: ServingDiagnostics,
  signal?: AbortSignal,
  diagnostic: DiagnosticSink = diagnosticsLog(cfg.log.level),
  phase?: StartupPhase,
): Promise<CoreServer> {
  const env = Deno.env.toObject();
  let templates = await loadContainerTemplates(env);
  const home = env.HOME ?? "";
  const normalizePath = containerPathKey(home);
  function findTemplate(name: string) {
    const entry = templates.find((item) => item.name === name);
    if (!entry || "error" in entry) {
      throw new Error(entry?.error ?? `Container template ${name} not found`);
    }
    return entry;
  }
  const pathPort: ContainerPathsPort = {
    async reload() {
      templates = await loadContainerTemplates(env);
      return templates.map(programTemplate);
    },
    async edit({ template, field, revision, ...edit }, targets) {
      try {
        return await writeTemplatePaths(
          template,
          field,
          edit,
          revision,
          env,
          cfg.state.path,
          async (candidate) => {
            for (const overrides of targets) {
              await validateContainerPaths(
                applyPathOverrides(candidate, overrides, normalizePath),
                home,
                protectedContainerPaths(home, env, cfg.state.path),
              );
            }
          },
        );
      } catch (error) {
        throw pathEditFailure(error);
      }
    },
    async prepare(template, previous, edit) {
      try {
        const choice = findTemplate(template);
        const next = editPathOverrides(previous, edit, normalizePath);
        await validateContainerPaths(
          applyPathOverrides(choice.template, next, normalizePath),
          home,
          protectedContainerPaths(home, env, cfg.state.path),
        );
        return next;
      } catch (error) {
        throw pathEditFailure(error);
      }
    },
    merge: (previous, defaults) =>
      mergePathOverrides(previous, defaults, normalizePath),
    project(name, overrides) {
      const paths = templates.find((entry) => entry.name === name)?.paths;
      return paths && effectiveContainerPaths(paths, overrides, normalizePath);
    },
    fingerprint(name, overrides) {
      const entry = templates.find((entry) => entry.name === name);
      if (!entry || "error" in entry) return entry?.error;
      try {
        const effective = applyPathOverrides(
          entry.template,
          overrides,
          normalizePath,
        );
        return JSON.stringify({
          ...effective,
          ...containerTemplatePaths(effective),
        });
      } catch (error) {
        return error instanceof Error
          ? error.message
          : "Cannot resolve container paths";
      }
    },
  };
  phase?.("templates-loaded");
  const ragSessionCodes = new Set<string>();
  function collectSessionCodes({ mint, accept }: SessionCodes): void {
    ragSessionCodes.add(mint);
    for (const code of accept) ragSessionCodes.add(code);
  }
  collectSessionCodes(containerAdapter.sessionCodes);
  const selected = await selectHarness(cfg.harness, env, signal);
  phase?.("harness-selected");
  const instance = describeInstance(cfg, selected, env);
  const index = new IndexStore(diagnostics?.section);
  type ProfileAdapterDescriptor = {
    id: string;
    kind: typeof containerAdapter.kind;
    label: string;
    displayName: string;
    profileID: string;
    upgradeOwner: null;
  };
  let instances: InstanceRegistry<
    InstanceDescriptor | ProfileAdapterDescriptor
  >;
  let profileInstances: ProfileInstancesStore;
  let placeEpochs: PlaceEpochsStore;
  let signing: SigningBroker;
  let signingUid: number;
  function bindProfile(profile: DockerProfile, recorded = false) {
    const descriptor = describeContainer(cfg.state.path, profile, env);
    const { digest, attach, transcript } = v2(descriptor);
    let hosted: ReturnType<typeof hostContractAdapter> | undefined;
    const lifecycle = createDockerHarness({
      config: descriptor.docker,
      statePath: cfg.state.path,
      attachOnly: true,
      recordPlaceEpoch: placeEpochs.record.bind(placeEpochs),
      async initialConfig() {
        const choice = findTemplate(profile.templateSnapshot.name);
        const overrides = programContainers.pathOverrides({
          instance: profile.key,
        });
        const effective = applyPathOverrides(
          choice.template,
          overrides,
          normalizePath,
        );
        await validateContainerPaths(
          effective,
          home,
          protectedContainerPaths(home, env, cfg.state.path),
        );
        return dockerConfigForProfile(profile, env, effective);
      },
      makeInner(_paths, externalTools, environment) {
        return attach(() => environment(descriptor.id), externalTools);
      },
      loadTemplates: () => loadContainerTemplates(env),
      pathOverrides: () =>
        programContainers.pathOverrides({ instance: descriptor.id }),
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
        wrapperVersion: signingWrapperVersion,
        async open({ home, ...placement }) {
          return signing.open({
            ...placement,
            directory: await installSigning(home, "container", signingUid),
          });
        },
      },
      log: (level, message) => diagnostic(level, message),
      status(status, cause) {
        programContainers.publishStatus(descriptor.id, status, cause);
        void hosted?.placeChanged().catch(function failed(error) {
          operationDiagnostic(
            diagnostic,
            "instance.attach",
            crypto.randomUUID(),
            error,
          );
        });
      },
    });
    const scope: ExecutionScope = profile.owner.kind === "other"
      ? { kind: "other", id: OTHER_CONTAINER_PROGRAM }
      : profile.owner;
    const instance = instances.add(descriptor, lifecycle, digest, transcript);
    const additional = [];
    if (!cfg.adapters.disabled.includes(containerAdapter.kind)) {
      const id = profileInstances.instanceFor(
        profile.key,
        containerAdapter.kind,
      );
      const publication = new TranscriptPublication(cfg.messages);
      hosted = hostContractAdapter({
        registration: containerAdapter,
        environment: function environment() {
          return lifecycle.environmentView(id);
        },
        settings: {},
        publication,
        adapter(report) {
          return containerAdapter.create({
            instanceID: id as InstanceID,
            report,
            log({ text }) {
              diagnostic("info", text);
            },
          });
        },
        bridgeDeps: {
          recoveryPolicy: cfg.messages,
          now: Date.now,
          diagnostic({ report, error }) {
            operationDiagnostic(
              diagnostic,
              `instance.report (${report})`,
              crypto.randomUUID(),
              error,
            );
          },
        },
      });
      additional.push(instances.add(
        {
          id,
          kind: containerAdapter.kind,
          label: `${
            instanceLabel(descriptor)
          }: ${containerAdapter.displayName}`,
          displayName: containerAdapter.displayName,
          profileID: profile.key,
          upgradeOwner: null,
        },
        hosted,
        undefined,
        publication,
      ));
    }
    return programContainers.add({
      instance,
      additional,
      lifecycle,
      scope,
      generation: profile.generation,
      template: profile.templateSnapshot.name,
      templateLabel: profile.templateSnapshot.label,
    }, recorded);
  }
  const programContainers: ProgramContainerRuntime =
    new ProgramContainerRuntime(
      SHIPPED_TEMPLATE.name,
      templates.map(programTemplate),
      undefined,
      async ({ scope, template }, generation, signal, paths) => {
        if (!paths) throw new Error("Container path storage is not ready");
        const choice = findTemplate(template);
        let recipe = choice.template;
        try {
          const candidate = applyPathOverrides(
            recipe,
            paths.overrides,
            normalizePath,
          );
          await validateContainerPaths(
            candidate,
            home,
            protectedContainerPaths(home, env, cfg.state.path),
          );
          recipe = candidate;
        } catch {
          // Keep the new profile and its inherited intents even if the file
          // disappeared or the new template conflicts. Explicit Start reports
          // the current validation error before launch or Podman mutation.
        }
        const profile = await createMaterializedDockerProfile(
          recipe,
          scope,
          generation,
          cfg.state.path,
          env,
          { signal, materialize: paths.materialize },
        );
        signal.throwIfAborted();
        return bindProfile(profile);
      },
      diagnostic,
      pathPort,
      function readEpoch(place) {
        return placeEpochs?.get(place);
      },
    );
  function v2(instance: Exclude<InstanceDescriptor, { kind: "opencode-v1" }>) {
    const { native } = instance;
    const digest = new InstanceDigest(
      instance,
      {
        ...v2DigestBinding({
          serviceFile: native.serviceFile,
          db: native.db,
          requestms: cfg.harness.requestms,
          attachments: cfg.attachments,
        }),
        policy: cfg.digest,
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
    function attach(
      environment: Parameters<typeof hostContractAdapter>[0]["environment"],
      externalTools?: Parameters<
        Parameters<typeof createDockerHarness>[0]["makeInner"]
      >[1],
    ) {
      let hostedReport:
        | Parameters<Parameters<typeof hostContractAdapter>[0]["adapter"]>[0]
        | undefined;
      const toolDefinitions = externalTools ?? hostExternalTools();
      const toolSignIns = placeToolSignIns(
        toolDefinitions,
        function epoch() {
          return typeof environment === "function"
            ? environment()?.epoch
            : environment.epoch;
        },
        function changed() {
          hostedReport?.status({ changed: ["providers"] });
        },
      );
      const registration = v2Registration(
        {
          serviceFile: native.serviceFile,
          nativeDbPath: native.db,
          harness: cfg.harness,
          messages: cfg.messages,
          digest: cfg.digest,
          catalogs: cfg.catalogs,
          attachments: cfg.attachments,
          toolSignIns,
          reader: digest.bridge.readMember.bind(digest.bridge),
        },
        "initialService" in native ? native.initialService : undefined,
        (error) => diagnostic("warn", `opencode V2 (${instance.id})`, error),
        fetch,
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
      collectSessionCodes(registration.sessionCodes);
      // This path is the native instance's registered host-side database,
      // including for a container whose data directory is mounted here.
      function nativeEnvironment(): EnvironmentView | undefined {
        const view = typeof environment === "function"
          ? environment()
          : environment;
        if (!view) return;
        const files = view.facets.files;
        return {
          ...view,
          facets: {
            ...view.facets,
            files: {
              async local(input, call) {
                if (input.path !== native.db && files) {
                  return await files.local(input, call);
                }
                call.signal.throwIfAborted();
                if (
                  input.path !== native.db || !isAbsolute(native.db) ||
                  !(await Deno.lstat(native.db)).isFile
                ) throw new Error("V2 native database is not a local file");
                call.signal.throwIfAborted();
                return { path: native.db };
              },
              shared: files
                ? files.shared.bind(files)
                : () => Promise.resolve({}),
              ...(files?.ignored && { ignored: files.ignored.bind(files) }),
            },
          },
        };
      }
      return hostContractAdapter({
        registration,
        environment: nativeEnvironment,
        settings: {},
        publication: transcript,
        externalTools: toolSignIns,
        digest: digest.bridge,
        async startDigest() {
          await digest.bridge.start();
          descriptorPhase(instance.id)?.("digest-worker-online");
        },
        adapterStorage: () => digest.bridge.adapterStorage,
        adapter(report, ports) {
          hostedReport = report;
          return registration.create({
            instanceID: instance.id as InstanceID,
            report,
            get storage() {
              return ports.storage;
            },
            get catalogSnapshots() {
              return ports.catalogSnapshots;
            },
            admission: hostedAdmission(
              digest.bridge.admission.bind(digest.bridge),
            ),
            log({ text }) {
              diagnostic("info", text);
            },
          });
        },
        bridgeDeps: {
          recoveryPolicy: cfg.messages,
          now: Date.now,
          diagnostic(value) {
            diagnostic("warn", `adapter reports (${instance.id})`, value);
          },
        },
      });
    }
    return {
      digest,
      attach,
      transcript,
    };
  }
  function descriptorPhase(id: string): StartupPhase | undefined {
    return id === "host" ? phase : undefined;
  }
  const upgrades = instance.kind === "opencode-v1"
    ? (() => {
      const { code, legacy } = opencodeV1SessionID;
      ragSessionCodes.add(code);
      const digest = new InstanceDigest(
        instance,
        {
          reads: opencodeV1ReadCodecs,
          provider: "opencode-v1",
          background: v1BackgroundIndex({
            harness: instance.native,
            index: cfg.index,
            attachments: cfg.attachments,
          }),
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
      instances = new InstanceRegistry<
        InstanceDescriptor | ProfileAdapterDescriptor
      >(
        instance,
        backend,
        digest,
        true,
        transcript,
      );
      return [createOpencodeV1Upgrade(legacy)];
    })()
    : (() => {
      const { digest, attach, transcript } = v2(instance);
      const environment: EnvironmentView = {
        id: instance.id,
        epoch: 0,
        facets: {
          ...(home && isAbsolute(home) && { home: { path: home } }),
          files: hostEnvironmentFiles(),
        },
      };
      instances = new InstanceRegistry<
        InstanceDescriptor | ProfileAdapterDescriptor
      >(
        instance,
        attach(environment),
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
    (keys) => readStartupPathMaterializations(cfg, keys),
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
        const setting = await readProgramContainer(
          cfg,
          OTHER_CONTAINER_PROGRAM,
        );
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
  phase?.("instances-discovered");
  return await startApplication(
    cfg,
    instances!,
    fromFileUrl(new URL("./web/dist/", import.meta.url)),
    {
      programContainers,
      bindPlaceEpochs(epochs) {
        placeEpochs = epochs;
      },
      bindProfileInstances(store) {
        profileInstances = store;
        for (const profile of recorded) {
          try {
            bindProfile(profile, true);
          } catch (error) {
            invalid(profile.key, error);
          }
        }
        programContainers.projectLegacyFailure(instances);
      },
      upgrades,
      index,
      diagnostics: diagnostics?.section,
      diagnostic,
      signal,
      phase,
      ragAdapter: configuredRag(cfg.rag.url, diagnostic),
      ragSessionResolver: (owners) => (nativeID) =>
        resolveRagSession(nativeID, ragSessionCodes, owners),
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
    const diagnostics = cfg.log.level === "debug"
      ? { section: startupSlices(diagnostic) }
      : undefined;
    app = await start(cfg, diagnostics, lifetime.signal, diagnostic, phase);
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
