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
import type { InstanceID } from "@otk/contract";
import { hostContractAdapter } from "./core/reports/host.ts";
import { legacyReportBinding } from "./core/reports/legacy-binding.ts";
import {
  indexBackground as v1BackgroundIndex,
  OpencodeV1Adapter,
  opencodeV1ReadCodecs,
  settingsIdentity as v1SettingsIdentity,
} from "@otk/harness-opencode-v1";
import { TranscriptPublication } from "./core/transcript-publication.ts";
import { IndexStore } from "./core/index/store.ts";
import { InstanceDigest } from "./core/digest/runtime.ts";
import type { ServingDiagnostics } from "./core/diagnostics.ts";
import { diagnosticsLog } from "./core/diagnostics-log.ts";
import {
  indexBackground as v2BackgroundIndex,
  opencodeV2ReadCodecs,
  OpencodeV2ServerAdapter,
  settingsIdentity as v2SettingsIdentity,
} from "@otk/harness-opencode-v2-server";
import { hostExternalTools } from "./core/features/host-claude-status.ts";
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
      directory: await installSigning(home, "host", uid),
    });
  } catch (cause) {
    operationDiagnostic(diagnostic, "signing.host", crypto.randomUUID(), cause);
  }
}
let memo: ServiceConfig | undefined;
export { standaloneSignInCommand };

export function config(): ServiceConfig {
  return memo ??= loadConfig({
    defaultsPath: fromFileUrl(new URL("./defaults/otk.toml", import.meta.url)),
    overlayPath: fromFileUrl(new URL("./config/otk.toml", import.meta.url)),
    env: Deno.env.toObject(),
  });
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
  const store = openApplicationStore(cfg.state.path, {
    ...cfg.storage,
    diagnostic: (message) => diagnostic("info", message),
  });
  try {
    phase?.("otk-store-open-migrated");
    return await compose(cfg, store, diagnostics, signal, diagnostic, phase);
  } catch (error) {
    if (store.connection.isOpen) await store.closeAsync();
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
  const saved = await firstStartAdapterSettings(
    settings,
    cfg.adapters,
    registrations.map(function kind(entry) {
      return entry.kind;
    }),
    upgradeEvidence,
  );
  function enabled(kind: string): boolean {
    return resolveAdapterEnabled(kind, cfg.adapters, saved);
  }
  const selected = await selectHarness(cfg.harness, env, signal, {
    registered: enabled(hostAdapterKinds.second.kind),
    fallback: enabled(hostAdapterKinds.first.kind),
  });
  phase?.("harness-selected");
  const primaryContainerEnabled = enabled(hostAdapterKinds.second.kind);
  const secondaryContainerEnabled = enabled(containerAdapter.kind);
  const containersEnabled = primaryContainerEnabled ||
    secondaryContainerEnabled;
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
  let instances: InstanceRegistry<
    AdapterInstanceDescriptor | ProfileAdapterDescriptor | NoHost
  >;
  let profileInstances: ProfileInstancesStore;
  let placeEpochs: PlaceEpochsStore;
  let signing: SigningBroker;
  let signingUid: number;
  function bindProfile(profile: DockerProfile, recorded = false) {
    const descriptor = {
      ...describeContainer(cfg.state.path, profile, env),
      adapterKind: hostAdapterKinds.second.kind,
    };
    const primary = primaryContainerEnabled ? v2(descriptor) : undefined;
    let hosted: ReturnType<typeof hostContractAdapter> | undefined;
    const lifecycle = createDockerHarness({
      config: descriptor.docker,
      statePath: cfg.state.path,
      credentialCommand: standaloneSignInCommand,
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
      makeInner: primary?.makeInner ?? function noInnerAdapter() {
        return noHarness;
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
    primary?.publishReads(lifecycle.core);
    const instance = primary
      ? instances.add(descriptor, lifecycle, primary.digest, primary.transcript)
      : new InstanceRuntime(descriptor, lifecycle);
    const additional = [];
    if (secondaryContainerEnabled) {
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
      ));
    }
    return programContainers.add({
      instance,
      placeOnly: !primary,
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
      containersEnabled
        ? async ({ scope, template }, generation, signal, paths) => {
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
        reads: opencodeV2ReadCodecs,
        provider: "opencode-v2-server",
        background: v2BackgroundIndex({
          serviceFile: native.serviceFile,
          db: native.db,
          requestms: cfg.harness.requestms,
          attachments: cfg.attachments,
        }),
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
    let readSession: Parameters<typeof legacyReportBinding>[0]["readSession"];
    let readProjects: Parameters<typeof legacyReportBinding>[0]["readProjects"];
    let readRepair: Parameters<typeof legacyReportBinding>[0]["readRepair"];
    const binding = legacyReportBinding({
      publication: transcript,
      recoveryPolicy: cfg.messages,
      holdChildren: true,
      now: Date.now,
      diagnostic: function reportDiagnostic(value) {
        diagnostic("warn", `adapter reports (${instance.id})`, value);
      },
      readSession: function getSession(id, signal) {
        return readSession!(id, signal);
      },
      readProjects: function getProjects(signal) {
        return readProjects!(signal);
      },
      readRepair: function getRepair(id, message, signal) {
        return readRepair!(id, message, signal);
      },
    });
    function makeInner(
      _paths?: unknown,
      externalTools?: Parameters<
        Parameters<typeof createDockerHarness>[0]["makeInner"]
      >[1],
    ) {
      const adapter = new OpencodeV2ServerAdapter(
        {
          serviceFile: native.serviceFile,
          harness: cfg.harness,
          messages: cfg.messages,
          digest: cfg.digest,
          catalogs: cfg.catalogs,
          attachments: cfg.attachments,
          externalTools: externalTools ??
            hostExternalTools(standaloneSignInCommand),
          report: binding.report,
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
      readSession = adapter.readReportedSession.bind(adapter);
      readProjects = adapter.readProjects.bind(adapter);
      readRepair = adapter.transcript.readRepair.bind(adapter.transcript);
      binding.bind(adapter.core, adapter.readPageFacts.bind(adapter));
      return adapter;
    }
    return {
      digest,
      makeInner,
      transcript,
      publishReads: binding.publishReads,
    };
  }
  function descriptorPhase(id: string): StartupPhase | undefined {
    return id === "host" ? phase : undefined;
  }
  if (!instance) {
    instances = new InstanceRegistry<
      AdapterInstanceDescriptor | ProfileAdapterDescriptor | NoHost
    >({ id: "host", kind: "none" }, noHarness, undefined, true);
  } else if (instance.kind === "opencode-v1") {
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
    const binding = legacyReportBinding({
      publication: transcript,
      now: Date.now,
      diagnostic: function reportDiagnostic(value) {
        diagnostic("warn", `adapter reports (${instance.id})`, value);
      },
      readSession: function readSession(id, signal) {
        return backend.readReportedSession(id, signal);
      },
      readProjects: function readProjects(signal) {
        return backend.readProjects(signal);
      },
      readQuestions: function readQuestions(id, signal) {
        return backend.refreshReportedQuestions(id, signal);
      },
      readOutcomes: function readOutcomes(input, call) {
        return backend.liveOutcomes(input, call);
      },
      readRepair: function readRepair(id, message, signal) {
        return backend.readReportedMessage(id, message, signal);
      },
      agentColor: function agentColor(id, agent) {
        return backend.reportedAgentColor(id, agent);
      },
      recoveryPolicy: cfg.messages,
    });
    const backend = new OpencodeV1Adapter(
      {
        ...cfg,
        harness: instance.native,
        report: binding.report,
        digestReadback: binding.digestReadback,
      },
      transcript,
      fetch,
      digest.bridge,
      diagnostic,
    );
    binding.bind(backend.core);
    instances = new InstanceRegistry<
      AdapterInstanceDescriptor | ProfileAdapterDescriptor | NoHost
    >(
      { ...instance, adapterKind: hostAdapterKinds.first.kind },
      backend,
      digest,
      true,
      transcript,
    );
  } else {
    const { digest, makeInner, transcript } = v2(instance);
    instances = new InstanceRegistry<
      AdapterInstanceDescriptor | ProfileAdapterDescriptor | NoHost
    >(
      { ...instance, adapterKind: hostAdapterKinds.second.kind },
      makeInner(),
      digest,
      true,
      transcript,
    );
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
        if (primaryContainerEnabled) {
          programContainers.projectLegacyFailure(instances);
        }
      },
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
