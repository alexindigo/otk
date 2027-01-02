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
  AdapterSettingsStore,
  openApplicationStore,
  type OtkDb,
  type PlaceEpochsStore,
  ProfileInstancesStore,
  readProgramContainer,
  readStartupPathMaterializations,
  SessionOwners,
  startApplication,
  writeExistingDatabase,
} from "./application.ts";
import {
  firstStartAdapterSettings,
  resolveAdapterEnabled,
} from "./core/adapter-settings.ts";
import { InstanceRuntime } from "./core/instances.ts";
import {
  agyArgv as standaloneSignInCommand,
  registration as containerAdapter,
} from "@otk/harness-antigravity-acp";
import type {
  BackgroundIndexCapability,
  Context,
  EnvironmentView,
  InstanceID,
  ReportPort,
  SessionCodes,
} from "@otk/contract";
import { hostEnvironmentFiles } from "./core/files/environment.ts";
import { hostContractAdapter } from "./core/reports/host.ts";
import { hostedAdmission } from "./core/reports/admission.ts";
import {
  registration as v1Registration,
  settingsIdentity as v1SettingsIdentity,
} from "@otk/harness-opencode-v1";
import { v1ReadCodecs } from "./core/digest/v1-read-codecs.ts";
import { TranscriptPublication } from "./core/transcript-publication.ts";
import { IndexStore } from "./core/index/store.ts";
import { InstanceDigest } from "./core/digest/runtime.ts";
import { v2DigestBinding } from "./core/digest/providers.ts";
import type { ServingDiagnostics } from "./core/diagnostics.ts";
import { diagnosticsLog } from "./core/diagnostics-log.ts";
import {
  readPlaceActivity,
  registration as v2Registration,
  settingsIdentity as v2SettingsIdentity,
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
  createDockerPlace,
  createMaterializedDockerProfile,
  demoteDockerProfile,
  dockerConfigForProfile,
  dockerPaths,
  type DockerProfile,
  editPathOverrides,
  effectiveContainerPaths,
  legacyDockerProfile,
  legacyOtherCustody,
  loadContainerTemplates,
  type LoadedContainerTemplate,
  mergePathOverrides,
  promoteDockerProfile,
  protectedContainerPaths,
  recordedDockerConfig,
  recordedDockerProfiles,
  resolveDockerConfig,
  SHIPPED_TEMPLATE,
  templateKind,
  TemplatePathEditError,
  validateContainerPaths,
  writeTemplatePaths,
} from "@otk/containers";
import {
  type AdapterSet,
  type ExecutionScope,
  instanceLabel,
  OperationFailure,
  OTHER_CONTAINER_PROGRAM,
  type ProgramTemplate,
} from "@otk/protocol";
import {
  type AdapterAdmissionDeps,
  adapterDetachOwners,
  evaluateAdapterDisable,
} from "./core/features/adapter-admission.ts";
import type { LiveAdapterSettings } from "./core/features/adapters.ts";
import type { InstanceLifecycle } from "./core/service.ts";
import {
  containerSshAuthScope,
  type SigningBroker,
} from "./core/features/signing-broker.ts";
import { defaultSigningScope } from "./core/features/signing-policy.ts";
import type { TargetBroker } from "./core/features/target-broker.ts";
import { resolveTargetSecret } from "./core/features/target-secrets.ts";
import {
  installSigning,
  renderContainerSshShim,
  renderGitSigningWrapper,
  signingProcessOwner,
  signingWrapperVersion,
} from "@otk/signing";
import {
  installTargets,
  renderAdbLaunchShim,
  renderTargetsLaunchShim,
} from "@otk/targets";
import {
  createAdbBrokerProxy,
  createAdbDeviceProvider,
  validateAdbDeviceConfig,
} from "@otk/target-adb";
import { createLibvirtLocalProvider } from "@otk/target-libvirt-local";
import { createSshTargetProvider } from "@otk/target-ssh";
import { createProxmoxLxcProvider } from "@otk/target-proxmox-lxc";
import { createDigitalOceanProvider } from "@otk/target-digitalocean";
import { AgoraRagAdapter } from "@otk/rag-agora";
import { resolveRagSession } from "./core/features/rag.ts";
import {
  describeContainer,
  describeInstance,
  type InstanceDescriptor,
  noHarness,
  selectHarness,
} from "./harness-selection.ts";
import {
  type ContainerPathsPort,
  ProgramContainerRuntime,
} from "./core/features/program-container-runtime.ts";
import { operationDiagnostic } from "./core/requests/failures.ts";
import { tryStateLock } from "./core/state-lock.ts";
import {
  startupDigestIdle,
  type StartupPhase,
  startupPhases,
  startupSlices,
} from "./core/startup-phases.ts";

export const hostAdapterKinds = {
  first: v1SettingsIdentity,
  second: v2SettingsIdentity,
} as const;

export function configuredHostKind(type: string): string | undefined {
  return Object.values(hostAdapterKinds).find(function matches(row) {
    return (row.runtimeKinds as readonly string[]).includes(type);
  })?.kind;
}

export async function usedAdapterKinds(
  owners: ReadonlySet<string>,
  slots: ReadonlySet<string>,
  type: string,
  discover: () => Promise<string | undefined>,
): Promise<ReadonlySet<string>> {
  const used = new Set(slots);
  if (owners.size > Number(owners.has("host"))) {
    used.add(hostAdapterKinds.second.kind);
  }
  if (owners.has("host")) {
    const host = configuredHostKind(type) ??
      (type === "auto" ? await discover() : undefined);
    if (host) used.add(host);
    else if (type === "auto") {
      used.add(hostAdapterKinds.first.kind);
      used.add(hostAdapterKinds.second.kind);
    }
  }
  return used;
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
      directory: await installSigning(
        home,
        "host",
        uid,
        (warning) => console.warn(`Host signing wrapper warning: ${warning}`),
      ),
      scope: defaultSigningScope,
    });
  } catch (cause) {
    operationDiagnostic(diagnostic, "signing.host", crypto.randomUUID(), cause);
  }
}
let memo: ServiceConfig | undefined;
export { standaloneSignInCommand };

/** Secondary container adapters receive the same late-bound host storage ports. */
export function containerAdapterContext(
  id: string,
  report: ReportPort,
  ports: Pick<Context, "storage" | "catalogSnapshots">,
  log: (text: string) => void,
): Context {
  return {
    instanceID: id as InstanceID,
    report,
    get storage() {
      return ports.storage;
    },
    get catalogSnapshots() {
      return ports.catalogSnapshots;
    },
    log({ text }) {
      log(text);
    },
  };
}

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
    kind: templateKind(entry.template),
    opencode: opencode?.version,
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
  const store = openApplicationStore(cfg.state.path, {
    ...cfg.storage,
    diagnostic: (message) => diagnostic("info", message),
  });
  try {
    phase?.("otk-store-open-migrated");
    return await compose(cfg, store, diagnostics, signal, diagnostic, phase);
  } catch (error) {
    if (store.connection.isOpen) await store.close();
    throw error;
  }
}

async function compose(
  cfg: ServiceConfig,
  store: OtkDb,
  diagnostics: ServingDiagnostics | undefined,
  signal: AbortSignal | undefined,
  diagnostic: DiagnosticSink,
  phase: StartupPhase | undefined,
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
    normalize: normalizePath,
  };
  phase?.("templates-loaded");
  const registrations = [
    hostAdapterKinds.first,
    hostAdapterKinds.second,
    {
      kind: containerAdapter.kind,
      label: containerAdapter.displayName,
      description: containerAdapter.description,
      runtimeKinds: [containerAdapter.kind],
    },
  ];
  const ragSessionCodes = new Set<string>();
  function collectSessionCodes({ mint, accept }: SessionCodes): void {
    ragSessionCodes.add(mint);
    for (const code of accept) ragSessionCodes.add(code);
  }
  collectSessionCodes(containerAdapter.sessionCodes);
  const settings = new AdapterSettingsStore(store);
  const profiles = new ProfileInstancesStore(store);
  async function upgradeEvidence() {
    const owners = new SessionOwners(store).instances();
    return await usedAdapterKinds(
      owners,
      profiles.occupiedSlots(owners),
      cfg.harness.type,
      discoverLegacyHost,
    );
  }
  async function discoverLegacyHost() {
    try {
      const selected = await selectHarness(cfg.harness, env, signal);
      return registrations.find(function matches(entry) {
        return "runtimeKinds" in entry &&
          (entry.runtimeKinds as readonly string[]).includes(selected.kind);
      })?.kind;
    } catch (error) {
      signal?.throwIfAborted();
      diagnostic("warn", "Could not discover the previous host adapter", error);
    }
  }
  await firstStartAdapterSettings(
    settings,
    cfg.adapters,
    registrations.map(function kind(entry) {
      return entry.kind;
    }),
    upgradeEvidence,
  );
  function enabled(kind: string): boolean {
    return resolveAdapterEnabled(kind, cfg.adapters, settings.list());
  }
  const selected = await selectHarness(cfg.harness, env, signal, {
    registered: enabled(hostAdapterKinds.second.kind),
    fallback: enabled(hostAdapterKinds.first.kind),
  });
  phase?.("harness-selected");
  const containersEnabled = !cfg.adapters.override ||
    enabled(hostAdapterKinds.second.kind) || enabled(containerAdapter.kind);
  const instance = selected && describeInstance(cfg, selected, env);
  const applied = new Set<string>();
  for (const row of registrations) if (enabled(row.kind)) applied.add(row.kind);
  const index = new IndexStore(diagnostics?.section);
  type ProfileAdapterDescriptor = {
    id: string;
    kind: typeof containerAdapter.kind;
    adapterKind?: string;
    label: string;
    displayName: string;
    profileID: string;
    upgradeOwner: null;
  };
  type NoHost = { id: "host"; kind: "none" };
  type AdapterInstanceDescriptor = InstanceDescriptor & {
    adapterKind?: string;
  };
  let profileInstances: ProfileInstancesStore;
  let placeEpochs: PlaceEpochsStore;
  let signing: SigningBroker;
  let signingUid: number;
  let targetBroker: TargetBroker;
  function bindProfile(profile: DockerProfile, recorded = false) {
    const scope: ExecutionScope = profile.owner.kind === "other"
      ? { kind: "other", id: OTHER_CONTAINER_PROGRAM }
      : profile.owner;
    const descriptor = {
      ...describeContainer(cfg.state.path, profile, env),
      adapterKind: hostAdapterKinds.second.kind,
    };
    const placeChanged = new Set<() => Promise<void>>();
    const secondaryListeners = new WeakMap<
      InstanceRuntime,
      () => Promise<void>
    >();
    const lifecycle = createDockerPlace({
      config: descriptor.docker,
      statePath: cfg.state.path,
      credentialCommand: standaloneSignInCommand,
      attachOnly: true,
      recordPlaceEpoch: placeEpochs.record.bind(placeEpochs),
      async initialConfig() {
        templates = await loadContainerTemplates(env);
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
      inspectActivity(serviceFile, signal) {
        return readPlaceActivity(serviceFile, cfg.harness.requestms, signal);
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
        sshWrapper: renderContainerSshShim(),
        wrapperVersion: signingWrapperVersion,
        async open({ home, ...placement }) {
          return signing.open({
            ...placement,
            scope: containerSshAuthScope(scope),
            directory: await installSigning(home, "container", signingUid),
          });
        },
      },
      targets: {
        wrapper: renderTargetsLaunchShim(),
        adbWrapper: renderAdbLaunchShim(),
        async open({ home, control }) {
          const directory = await installTargets(home, signingUid);
          const broker = await targetBroker.open({
            scope,
            directory,
            stagingDir: control,
          });
          try {
            const adb = await createAdbBrokerProxy({
              socketPath: directory.adbSocketPath,
              validateDirectory: directory.validate,
              resolveAllowedDevices: () =>
                targetBroker.grantedTargetsForScope(scope)
                  .filter((target) => target.provider === "adb-device")
                  .map((target) => validateAdbDeviceConfig(target.config)),
              subscribeGrants: (changed) =>
                targetBroker.feature.listenAuthorization(changed),
            });
            return {
              async close() {
                const results = await Promise.allSettled([
                  adb.close(),
                  broker.close(),
                ]);
                const errors = results.flatMap((r) =>
                  r.status === "rejected" ? [r.reason] : []
                );
                if (errors.length) {
                  throw new AggregateError(
                    errors,
                    "Target endpoints failed to close",
                  );
                }
              },
            };
          } catch (error) {
            await broker.close();
            throw error;
          }
        },
      },
      log: (level, message) => diagnostic(level, message),
      status(status, cause) {
        programContainers.publishStatus(descriptor.id, status, cause);
        for (const notify of placeChanged) {
          void notify().catch(function failed(error) {
            operationDiagnostic(
              diagnostic,
              "instance.attach",
              crypto.randomUUID(),
              error,
            );
          });
        }
      },
    });
    function makeAdapter(kind: string): InstanceRuntime | undefined {
      if (kind === hostAdapterKinds.second.kind) {
        const primary = v2(descriptor);
        const harness = lifecycle.createPrimaryHarness(
          (_paths, externalTools, environment) =>
            primary.attach(() => environment(descriptor.id), externalTools),
        );
        return instances.add(
          descriptor,
          harness,
          primary.digest,
          primary.transcript,
        );
      }
      if (kind !== containerAdapter.kind) return;
      const id = profileInstances.instanceFor(
        profile.key,
        containerAdapter.kind,
      );
      const publication = new TranscriptPublication(cfg.messages);
      const hosted = hostContractAdapter({
        registration: containerAdapter,
        environment: function environment() {
          return lifecycle.environmentView(id);
        },
        settings: {},
        publication,
        adapter(report, ports) {
          return containerAdapter.create(
            containerAdapterContext(
              id,
              report,
              ports,
              (text) => diagnostic("info", text),
            ),
          );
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
      const owner = instances.add(
        {
          id,
          kind: containerAdapter.kind,
          adapterKind: containerAdapter.kind,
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
      );
      const notify = () => hosted.placeChanged();
      placeChanged.add(notify);
      secondaryListeners.set(owner, notify);
      return owner;
    }
    function forgetAdapter(owner: InstanceRuntime): void {
      const listener = secondaryListeners.get(owner);
      if (!listener) return;
      secondaryListeners.delete(owner);
      placeChanged.delete(listener);
    }
    const primary = enabled(hostAdapterKinds.second.kind)
      ? makeAdapter(hostAdapterKinds.second.kind)
      : undefined;
    const secondary = enabled(containerAdapter.kind)
      ? makeAdapter(containerAdapter.kind)
      : undefined;
    return programContainers.add({
      instance: new InstanceRuntime(descriptor, noHarness),
      primary,
      placeOnly: !primary,
      additional: secondary ? [secondary] : [],
      makeAdapter,
      forgetAdapter,
      lifecycle,
      scope,
      generation: profile.generation,
      template: profile.templateSnapshot.name,
      templateLabel: profile.templateSnapshot.label,
      staged: profile.staged,
      privateHome: dockerPaths(descriptor.docker).home,
      ...(profile.key === OTHER_CONTAINER_PROGRAM ? {} : {
        promoteProfile: async () => {
          await promoteDockerProfile(profile);
        },
        demoteProfile: async () => {
          await demoteDockerProfile(profile);
        },
      }),
    }, recorded);
  }
  const programContainers: ProgramContainerRuntime =
    new ProgramContainerRuntime(
      SHIPPED_TEMPLATE.name,
      templates.map(programTemplate),
      undefined,
      containersEnabled
        ? async ({ scope, template }, generation, signal, paths, options) => {
          if (!paths) throw new Error("Container path storage is not ready");
          templates = await loadContainerTemplates(env);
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
            {
              signal,
              materialize: paths.materialize,
              ...(options?.staged ? { staged: true } : {}),
              sourceHome: options?.sourceHome,
            },
          );
          signal.throwIfAborted();
          return bindProfile(profile);
        }
        : undefined,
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
        Parameters<
          ReturnType<typeof createDockerPlace>["createPrimaryHarness"]
        >[0]
      >[1],
    ) {
      let hostedReport:
        | Parameters<Parameters<typeof hostContractAdapter>[0]["adapter"]>[0]
        | undefined;
      const toolDefinitions = externalTools ??
        hostExternalTools(standaloneSignInCommand);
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
          superviseStartup: true,
          ...("docker" in instance && {
            upgradeDatabase: {
              root: instance.docker.data,
              write: writeExistingDatabase,
            },
          }),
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
  function makeHost(instance?: InstanceDescriptor): {
    descriptor: AdapterInstanceDescriptor | NoHost;
    harness: InstanceRuntime["harness"];
    digest?: InstanceDigest;
    transcript?: TranscriptPublication;
  } {
    if (!instance) {
      return { descriptor: { id: "host", kind: "none" }, harness: noHarness };
    }
    if (instance.kind === "opencode-v1") {
      let background: BackgroundIndexCapability;
      const digest = new InstanceDigest(
        instance,
        {
          reads: v1ReadCodecs,
          provider: "opencode-v1",
          managedReader: true,
          background: {
            setup(input, call) {
              return background.setup(input, call);
            },
            get reads() {
              return background.reads;
            },
          },
          policy: cfg.digest,
          deletionChanged: (id, deleted): void => {
            if (deleted) hosted.observeDurableRemoval(id);
          },
        },
        diagnostic,
        diagnostics,
      );
      const transcript = new TranscriptPublication(cfg.messages);
      const registration = v1Registration(
        { ...cfg, harness: instance.native },
        fetch,
        diagnostic,
      );
      collectSessionCodes(registration.sessionCodes);
      const hosted = hostContractAdapter({
        registration,
        environment: {
          id: instance.id,
          epoch: 0,
          facets: {
            ...(home && isAbsolute(home) && { home: { path: home } }),
            files: hostEnvironmentFiles(),
          },
        },
        settings: {},
        publication: transcript,
        digest: digest.bridge,
        async startDigest() {
          await digest.bridge.start();
          descriptorPhase(instance.id)?.("digest-worker-online");
        },
        adapterStorage: () => digest.bridge.adapterStorage,
        adapter(report, ports) {
          const adapter = registration.create({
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
          background = adapter.capabilities!["index.background"]!;
          return adapter;
        },
        bridgeDeps: {
          recoveryPolicy: cfg.messages,
          now: Date.now,
          diagnostic(value) {
            diagnostic("warn", `adapter reports (${instance.id})`, value);
          },
        },
      });
      return {
        descriptor: { ...instance, adapterKind: hostAdapterKinds.first.kind },
        harness: hosted,
        digest,
        transcript,
      };
    }
    const { digest, attach, transcript } = v2(instance);
    const environment: EnvironmentView = {
      id: instance.id,
      epoch: 0,
      facets: {
        ...(home && isAbsolute(home) && { home: { path: home } }),
        files: hostEnvironmentFiles(),
      },
    };
    return {
      descriptor: { ...instance, adapterKind: hostAdapterKinds.second.kind },
      harness: attach(environment),
      digest,
      transcript,
    };
  }
  const initial = makeHost(instance);
  const instances = new InstanceRegistry<
    AdapterInstanceDescriptor | ProfileAdapterDescriptor | NoHost
  >(
    initial.descriptor,
    initial.harness,
    initial.digest,
    true,
    initial.transcript,
  );
  function liveAdapterSettings(
    deps: AdapterAdmissionDeps,
    lifecycle: () => InstanceLifecycle,
  ): LiveAdapterSettings {
    type Host = ReturnType<typeof makeHost>;
    let admitted: { owners: InstanceRuntime[]; host?: Host };
    async function admit(change: AdapterSet): Promise<() => void> {
      const touchesHost = Object.values(hostAdapterKinds).some(({ kind }) =>
        kind === change.kind
      );
      const hostKind = instances.default.descriptor.kind;
      const enabledAfter = (kind: string) =>
        change.kind === kind ? change.enabled : applied.has(kind);
      const selection = touchesHost
        ? await selectHarness(cfg.harness, env, signal, {
          registered: enabledAfter(hostAdapterKinds.second.kind),
          fallback: enabledAfter(hostAdapterKinds.first.kind),
        })
        : undefined;
      const nextKind = touchesHost ? selection?.kind ?? "none" : hostKind;
      return () => {
        const owners = adapterDetachOwners(instances, change, nextKind);
        evaluateAdapterDisable(owners, deps, change.force === true);
        const host = nextKind !== hostKind
          ? makeHost(selection && describeInstance(cfg, selection, env))
          : undefined;
        admitted = { owners, host };
      };
    }
    async function reconcile(change: AdapterSet): Promise<void> {
      const { owners, host } = admitted;
      const life = lifecycle();
      const detached = new Set(owners);
      for (const profile of programContainers.listProfiles()) {
        for (const owner of profile.additional ?? []) {
          if (detached.has(owner)) profile.forgetAdapter?.(owner);
        }
      }
      // Fence all admitted owners before yielding to any individual cleanup.
      await Promise.all(owners.map((owner) => life.detach(owner)));
      if (host) {
        const { next } = instances.replaceDefault(
          host.descriptor,
          host.harness,
          host.digest,
          host.transcript,
        );
        void life.attach(next);
      }
      const primaryKind = hostAdapterKinds.second.kind;
      for (const profile of programContainers.listProfiles()) {
        const id = profile.instance.descriptor.id;
        if (!change.enabled) {
          if (profile.primary && detached.has(profile.primary)) {
            programContainers.setPrimaryInstance(id, undefined);
          }
          for (const owner of profile.additional ?? []) {
            if (detached.has(owner)) {
              programContainers.detachAdditional(id, owner.descriptor.id);
            }
          }
          continue;
        }
        if (
          profile.primary?.descriptor.adapterKind === change.kind ||
          profile.additional?.some((owner) =>
            owner.descriptor.adapterKind === change.kind
          )
        ) continue;
        const owner = profile.makeAdapter?.(change.kind);
        if (!owner) continue;
        if (change.kind === primaryKind) {
          programContainers.setPrimaryInstance(id, owner);
        } else programContainers.attachAdditional(id, owner);
        void life.attach(owner);
      }
      if (change.kind === primaryKind) {
        if (change.enabled) programContainers.projectLegacyFailure(instances);
        else instances.unavailable.delete(OTHER_CONTAINER_PROGRAM);
      }
      life.publishRoster();
    }
    return { admit, reconcile };
  }
  const invalid = (id: string, cause: unknown) =>
    operationDiagnostic(
      diagnostic,
      `instance.discover (${id})`,
      crypto.randomUUID(),
      cause,
    );
  const recorded: DockerProfile[] = containersEnabled
    ? await recordedDockerProfiles(
      cfg.state.path,
      env,
      invalid,
      (keys) => readStartupPathMaterializations(cfg, keys),
    ).catch((error) => {
      invalid("profiles", error);
      return [];
    })
    : [];
  if (containersEnabled) {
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
  }
  phase?.("instances-discovered");
  return await startApplication(
    cfg,
    instances!,
    fromFileUrl(new URL("./web/dist/", import.meta.url)),
    {
      store,
      adapterSettings: {
        store: settings,
        registrations: registrations.map(
          function adapterRow({ kind, label, description }) {
            return { kind, label, description };
          },
        ),
        applied,
        live: liveAdapterSettings,
      },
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
        if (enabled(hostAdapterKinds.second.kind)) {
          programContainers.projectLegacyFailure(instances);
        }
      },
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
      targetProviders: [
        createAdbDeviceProvider(),
        createLibvirtLocalProvider(
          isAbsolute(cfg.state.path) ? { stateDir: cfg.state.path } : undefined,
        ),
        createSshTargetProvider(
          isAbsolute(cfg.state.path) ? { stateDir: cfg.state.path } : undefined,
        ),
        createProxmoxLxcProvider({
          ...(isAbsolute(cfg.state.path) ? { stateDir: cfg.state.path } : {}),
          resolveSecret: resolveTargetSecret,
        }),
        createDigitalOceanProvider({
          ...(isAbsolute(cfg.state.path) ? { stateDir: cfg.state.path } : {}),
          resolveSecret: resolveTargetSecret,
        }),
      ],
      targetBroker(broker) {
        targetBroker = broker;
      },
    },
  );
}
if (import.meta.main && Deno.args[0] === "migrate") {
  try {
    const { runMigrationCommand } = await import("./tools/migrations/cli.ts");
    Deno.exitCode = await runMigrationCommand(Deno.args.slice(1));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
} else if (import.meta.main && Deno.args[0] === "bind-legacy-other") {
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
    await Deno.mkdir(cfg.state.path, { recursive: true, mode: 0o700 });
    using stateLock = await tryStateLock(cfg.state.path);
    if (!stateLock) {
      throw new Error(`Another OTK is already using ${cfg.state.path}`);
    }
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
