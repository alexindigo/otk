// SPDX-License-Identifier: LGPL-3.0-only
import { registerStorageUsage } from "./core/features/storage-usage.ts";
import { RequestHandles } from "./core/features/request-handles.ts";
import { directoryCatalogSnapshots } from "./core/reports/catalog-snapshots.ts";
import { registerTaskImages } from "./core/features/task-images.ts";
import {
  AdapterSettingsStore,
  CatalogSnapshots,
  Checkouts,
  ComputeTargetsStore,
  ContainerDrainsStore,
  Finishes,
  Frecency,
  HeldTranscripts,
  ImageRootGrantsStore,
  type OtkDb,
  PermissionStore,
  PlaceEpochsStore,
  PluginStore,
  Prefs,
  ProfileInstancesStore,
  ProgramStore,
  Projects,
  ProjectStatusStore,
  ProjectTemplates,
  PromptLedgerStore,
  ProviderSignIns,
  readRetiredPreference,
  Requests,
  SavedBranches,
  Seen,
  SessionOwners,
  SigningStore,
  Tasks,
  writeExistingDatabase,
} from "@otk/store";
import { openApplicationStore } from "./core/application-store.ts";
import {
  CollapsedPartCache,
  type CoreServer,
  type DiagnosticSink,
  FormsFeature,
  type FrameSource,
  frecencyOptions,
  IndexStore,
  type InstanceRegistry,
  LocalFiles,
  prefsOptions,
  PromptLedger,
  protectedConfigPaths,
  ReadAdmission,
  registerAgents,
  registerCommands,
  registerFiles,
  registerForms,
  registerFrecency,
  registerHistory,
  registerLayout,
  registerLocalFiles,
  registerModels,
  registerPermissions,
  registerPrefs,
  registerPrompt,
  registerQuestions,
  registerResources,
  registerRevert,
  registerSessionActions,
  registerSessionQueue,
  registerSessions,
  registerShell,
  registerSource,
  registerStorageReconciliation,
  registerUsage,
  RpcRegistry,
  type ServiceConfig,
  startCore,
} from "./core/mod.ts";
import { InboxFeature } from "./core/features/inbox.ts";
import { PluginFeature } from "./core/plugins/feature.ts";
import { PeerMessagingFeature } from "./core/features/peer-messaging.ts";
import {
  defaultSigningSources,
  SigningHolder,
} from "./core/features/signing-holder.ts";
import { PermissionFeature } from "./core/features/approvals.ts";
import { RequestAttention } from "./core/features/request-attention.ts";
import { HeldTranscriptWindow } from "./core/features/held-transcripts.ts";
import { HelperStartLabels } from "./core/features/helper-start-labels.ts";
import { registerDigests } from "./core/features/digests.ts";
import { NavigationDefault } from "./core/features/navigation-default.ts";
import { registerProjectEdit } from "./core/features/project-edit.ts";
import { registerProviders } from "./core/features/providers.ts";
import { registerRag } from "./core/features/rag.ts";
import { registerSavedBranches } from "./core/features/saved-branches.ts";
import {
  createCatalogCodecs,
  registerCatalogs,
} from "./core/features/catalogs.ts";
import type { SectionObserver } from "./core/diagnostics.ts";
import { diagnosticsLog } from "./core/diagnostics-log.ts";
import type { ProgramContainerRuntime } from "./core/features/program-container-runtime.ts";
import { ContainerDrainCoordinator } from "./core/features/container-drain.ts";
import { SigningBroker } from "./core/features/signing-broker.ts";
import { TargetBroker } from "./core/features/target-broker.ts";
import { TargetReaper } from "./core/features/target-reaper.ts";
import { TargetsFeature } from "./core/features/targets.ts";
import { SigningPeers } from "./core/peers/pool.ts";
import { WebSocketPeerTransport } from "./core/peers/websocket.ts";
import { TerminalHost } from "./core/terminals/host.ts";
import { TerminalMux } from "./core/terminals/mux.ts";
import { InlineImages } from "./core/files/inline-images.ts";
import { LocalFileHttp } from "./core/files/local-file-http.ts";
import { ImageRoots } from "./core/files/image-roots.ts";
import { terminalDataDirectory } from "./core/terminals/env.ts";
import {
  registerTerminals,
  terminalScope,
  terminalTransportFailure,
} from "./core/features/terminals.ts";
import { operationDiagnostic } from "./core/requests/failures.ts";
import { bindInstanceDigests } from "./core/digest/runtime.ts";
import { digestProgressSource } from "./core/features/digest-progress.ts";
import { OwnershipMap } from "./core/index/ownership.ts";
import {
  PlacementResolver,
  selectCreateInstance,
  selectCreateSlot,
} from "./core/placement.ts";
import { unavailableContainer } from "./core/features/program-container-runtime.ts";
import type { StartupPhase } from "./core/startup-phases.ts";
import {
  type AdapterRegistration,
  type LiveAdapterSettings,
  registerAdapterSettings,
} from "./core/features/adapters.ts";
import type { AdapterAdmissionDeps } from "./core/features/adapter-admission.ts";
import type { InstanceLifecycle } from "./core/service.ts";

export {
  AdapterSettingsStore,
  openApplicationStore,
  ProfileInstancesStore,
  SessionOwners,
  writeExistingDatabase,
};
export type { OtkDb, PlaceEpochsStore };

/** Read startup policy before selecting a backend; release before serving opens storage. */
export async function readProgramContainer(
  cfg: ServiceConfig,
  program: string,
) {
  const store = openApplicationStore(cfg.state.path, {
    ...cfg.storage,
    backgroundCheckpoint: false,
  });
  try {
    return new ProgramStore(store).container(program);
  } finally {
    await store.close();
  }
}

/** Read committed container path materialization witnesses before serving opens storage. */
export async function readStartupPathMaterializations(
  cfg: ServiceConfig,
  instances: readonly string[],
): Promise<ReadonlySet<string>> {
  const store = openApplicationStore(cfg.state.path, {
    ...cfg.storage,
    backgroundCheckpoint: false,
  });
  try {
    const paths = new ProgramStore(store).paths;
    return new Set(
      instances.filter((instance) => paths.isMaterialized(instance)),
    );
  } finally {
    await store.close();
  }
}

/** Shipped application features, independent of the selected native backend. */
export async function startApplication(
  cfg: ServiceConfig,
  instances: InstanceRegistry,
  staticRoot: string,
  options: {
    store?: OtkDb;
    adapterSettings?: {
      store: AdapterSettingsStore;
      registrations: readonly AdapterRegistration[];
      applied: Set<string>;
      live?(
        deps: AdapterAdmissionDeps,
        lifecycle: () => InstanceLifecycle,
      ): LiveAdapterSettings;
    };
    index?: IndexStore;
    diagnostics?: SectionObserver;
    diagnostic?: DiagnosticSink;
    signal?: AbortSignal;
    sources?: readonly FrameSource[];
    environment?: Readonly<Record<string, string>>;
    programContainers?: ProgramContainerRuntime;
    bindProfileInstances?: (instances: ProfileInstancesStore) => void;
    bindPlaceEpochs?: (epochs: PlaceEpochsStore) => void;
    phase?: StartupPhase;
    signingBroker?: (broker: SigningBroker) => Promise<void>;
    targetProviders?: ConstructorParameters<typeof TargetsFeature>[1];
    targetBroker?: (broker: TargetBroker) => Promise<void> | void;
    ragAdapter?: Parameters<typeof registerRag>[1];
    ragSessionResolver?: (
      owners: Pick<OwnershipMap, "get">,
    ) => Parameters<typeof registerRag>[2];
  } = {},
): Promise<CoreServer> {
  const diagnostic = options.diagnostic ?? diagnosticsLog(cfg.log.level);
  const environment = Object.freeze({
    ...options.environment ?? Deno.env.toObject(),
  });
  const instance = instances.default;
  const sources: FrameSource[] = [...options.sources ?? []];
  let closePreparedStorage: (() => Promise<void>) | undefined;
  let terminals: TerminalHost | undefined;
  let terminalSockets: TerminalMux | undefined;
  let drains: ContainerDrainCoordinator | undefined;
  let core: CoreServer | undefined;
  type Attempt = (release: () => unknown) => Promise<void>;
  // Owned by composition until passed to startCore, which joins its own rollback.
  let rollbackPrepared: ((attempt: Attempt) => Promise<void>) | undefined =
    async (attempt) => {
      for (const source of sources.reverse()) {
        await attempt(() => source.close?.());
      }
      for (const owner of instances.values()) await attempt(() => owner.stop());
      await attempt(() => closePreparedStorage?.());
    };
  try {
    const store = options.store ?? openApplicationStore(cfg.state.path, {
      ...cfg.storage,
      diagnostic: (message) => diagnostic("info", message),
    });
    closePreparedStorage = () => store.close();
    if (!options.store) options.phase?.("otk-store-open-migrated");
    options.bindPlaceEpochs?.(new PlaceEpochsStore(store));
    const profileInstancesStore = new ProfileInstancesStore(store);
    options.bindProfileInstances?.(profileInstancesStore);
    const index = options.index ?? new IndexStore();
    const ownership = new OwnershipMap(new SessionOwners(store), diagnostic);
    const heldTranscripts = new HeldTranscriptWindow(
      new HeldTranscripts(store),
    );
    const stopPlacement = ownership.observePlacement((id) =>
      index.refreshPlacement(id)
    );
    sources.push({ listen: () => () => {}, close: stopPlacement });
    index.bindProjectOwners(ownership, instance.descriptor.id);
    const digests = bindInstanceDigests(
      instances,
      index,
      ownership,
      diagnostic,
      options.signal,
    );
    if (digests.bridges.size || instances.expandable) {
      sources.push(digestProgressSource(digests));
    }
    sources.push({ listen: () => () => {}, close: digests.close });
    const backend = instance.harness;
    const requestHandles = new RequestHandles(instances);
    index.requestID = (session, kind, id) =>
      requestHandles.observedID(index.sessionInstance(session), kind, id);
    options.signal?.throwIfAborted();
    const pluginStorage = new PluginStore(store);
    const catalogSnapshots = new CatalogSnapshots(store);
    const helperStartLabels = new HelperStartLabels(
      ({ provider, model }, scope) => {
        try {
          const active = [...instances.values()]
            .filter((instance) => instance.publication().active())
            .map((instance) => instance.descriptor.id);
          return catalogSnapshots.modelLabel(
            active,
            scope.instance,
            scope.directory,
            provider,
            model,
          );
        } catch (error) {
          // An optional name must not block delivery of the original failure.
          diagnostic("warn", "helper-start model label", error);
        }
      },
    );
    const installStorage = (owner: typeof instance): Promise<void> => {
      owner.harness.storage?.(pluginStorage.scopeInstance(owner.descriptor));
      owner.harness.catalogSnapshots?.(
        directoryCatalogSnapshots(catalogSnapshots, owner.descriptor.id),
      );
      return Promise.resolve();
    };
    await installStorage(instance);
    options.signal?.throwIfAborted();
    const prefs = new Prefs(store, prefsOptions);
    const frecency = new Frecency(store, frecencyOptions);
    const rpc = new RpcRegistry(
      () => instances.default.harness,
      store,
      digests.interactive,
      (id) => index.getMetadata(id),
    );
    registerRag(
      rpc,
      options.ragAdapter,
      options.ragSessionResolver?.(ownership),
    );
    const principal = () => cfg.auth.username.toLowerCase() || "local";
    const tasks = new Tasks(store);
    const seen = new Seen(store);
    seen.upgradeOpened(
      principal(),
      () => tasks.list().flatMap((task) => task.sessions),
    );
    const signing = new SigningStore(store);
    const holder = new SigningHolder(
      signing,
      function suggestedSigningSources() {
        return defaultSigningSources(environment);
      },
    );
    const peerTransport = new WebSocketPeerTransport();
    const signingPeers = new SigningPeers(signing, peerTransport, {
      id: holder.id,
      label: `OTK ${cfg.server.host}:${cfg.server.port}`,
      offers() {
        return holder.view().pool.map(
          function offer({ fingerprint, publicKey, label, online }) {
            return { fingerprint, publicKey, label, online };
          },
        );
      },
      refresh: () => holder.refresh(),
      sign: (key, data, flags) => holder.sign(key, data, flags),
    });
    const permissionStore = new PermissionStore(store);
    const imageRootGrants = new ImageRootGrantsStore(store);
    const inbox = new InboxFeature(
      {
        projects: new Projects(store),
        projectStatus: new ProjectStatusStore(store),
        programs: new ProgramStore(store, signing, undefined, imageRootGrants),
        signing: holder,
        signingPeers,
        tasks,
        seen,
        permissions: permissionStore,
        finishes: new Finishes(store),
        templates: new ProjectTemplates(store),
        checkouts: new Checkouts(store),
      },
      index,
      principal,
      undefined,
      digests.attention,
      cfg.digest.publishrows,
      cfg.digest.maxpending,
      digests.hydrate,
      digests.discoveryProject,
      undefined,
      options.programContainers,
      new Requests(store),
      digests.projectEvidence && {
        read: digests.projectEvidence,
        diagnostic: (error) =>
          diagnostic("warn", "project Git evidence", error),
      },
    );
    sources.push({
      listen: () => () => {},
      close: digests.observeAbsent((ids) =>
        inbox.retireAbsentRestoredFinishes(ids)
      ),
    });
    const containers = options.programContainers;
    const desiredFor = (scope: import("./core/placement.ts").PlacementScope) =>
      inbox.programs?.desiredExecution(principal(), scope);
    rpc.bindSessions(
      instances,
      ownership,
      new PlacementResolver(
        instance.descriptor.id,
        (scope) => {
          const desired = desiredFor(scope);
          if (desired?.mode === "host") return "host";
          if (desired) {
            return containers?.instanceFor(desired) ??
              (containers?.configured() ? "unavailable-placement" : undefined);
          }
        },
        (id) => containers?.configured() || !!instances.get(id),
      ),
      containers?.configured()
        ? {
          owner: (scope) => inbox.programs?.placementOwner(principal(), scope),
          place: async (scope, execution) => {
            const pinned = execution?.instanceID;
            if (
              pinned && pinned !== instance.descriptor.id
            ) return await containers.start(pinned);
            const desired = pinned ? undefined : desiredFor(scope);
            const expected = scope.waitFor;
            if (
              !pinned && expected &&
              (desired?.mode !== "container" ||
                expected.template !== desired.template ||
                expected.scope.kind !== desired.scope.kind ||
                expected.scope.id !== desired.scope.id)
            ) {
              throw unavailableContainer(
                new Error(
                  "The execution setting changed. Start a new session to use the new setting.",
                ),
              );
            }
            if (scope.instance !== undefined && !pinned) {
              const id = selectCreateInstance(
                scope.instance,
                instance.descriptor.id,
                desired?.mode === "container"
                  ? containers.instancesFor(desired)
                  : [],
                function connected(target) {
                  return instances.get(target)?.nativeReady === true;
                },
              );
              execution?.pinInstance?.(id);
              return id;
            }
            if (desired?.mode === "container") {
              const startedID = await containers.start(
                desired,
                scope.slot === undefined
                  ? (id) => execution?.pinInstance?.(id)
                  : undefined,
              );
              if (scope.slot !== undefined) {
                const candidates = containers.instancesFor(desired).flatMap(
                  function describe(id) {
                    const runtime = instances.get(id);
                    return runtime
                      ? [{
                        id,
                        kind: runtime.descriptor.kind,
                        adapterKind: runtime.descriptor.adapterKind,
                      }]
                      : [];
                  },
                );
                const chosen = selectCreateSlot(
                  scope.slot,
                  startedID,
                  candidates,
                  function usable(id) {
                    const status = instances.get(id)?.container?.status;
                    return status !== "error" && status !== "needs-recovery";
                  },
                );
                if (chosen !== startedID) {
                  return await containers.start(
                    chosen,
                    (id) => execution?.pinInstance?.(id),
                  );
                }
                await execution?.pinInstance?.(chosen);
                return chosen;
              }
              return startedID;
            }
            if (scope.slot !== undefined && !pinned) {
              const host = instances.default.descriptor;
              const chosen = selectCreateSlot(
                scope.slot,
                host.id,
                [host],
                function connected(target) {
                  return instances.get(target)?.nativeReady === true;
                },
              );
              await execution?.pinInstance?.(chosen);
              return chosen;
            }
            if (!pinned) await execution?.pinInstance?.(instance.descriptor.id);
            return instance.descriptor.id;
          },
          resume: async (id) => {
            if (id !== instance.descriptor.id) await containers.start(id);
          },
        }
        : undefined,
    );
    sources.push(inbox);
    if (inbox.programs) sources.push(inbox.programs.executionNotices);
    if (inbox.signing) {
      sources.push(inbox.signing);
      sources.push({
        listen: () => () => {},
        close: () => signingPeers.close(),
      });
      signingPeers.start();
      if (options.signingBroker) {
        const broker = new SigningBroker(inbox.signing);
        sources.push({ listen: () => () => {}, close: () => broker.close() });
        await options.signingBroker(broker);
      }
    }
    inbox.register(rpc);
    const targets = new TargetsFeature(
      new ComputeTargetsStore(store),
      options.targetProviders ?? [],
      {
        listenScopeChanges: (changed) =>
          inbox.programs?.store.listen(() => changed()) ?? (() => {}),
        scopeActive(scope) {
          if (scope.kind !== "program") return true;
          return inbox.programs?.store.hasActive(principal(), scope.id) ?? true;
        },
      },
    );
    targets.register(rpc);
    sources.push(targets);
    let targetBroker: TargetBroker | undefined;
    const targetReaper = new TargetReaper(targets, {
      hasActiveWork: (targetID) =>
        targetBroker?.hasActiveWork(targetID) ?? false,
      onError: (context, error) =>
        operationDiagnostic(
          diagnostic,
          `targets.reaper.${context}`,
          crypto.randomUUID(),
          error,
        ),
    });
    // Run startup target reconciliation asynchronously so hypervisor/cloud
    // probes never delay HTTP port binding. start() synchronously snapshots
    // pre-boot `creating` fork IDs here (before targetBroker/HTTP admission)
    // so live forks created after startup are excluded from crash recovery;
    // stop() aborts and joins any in-flight pass.
    targetReaper.start({ startupReconcile: true });
    sources.push({
      listen: () => () => {},
      close: () => targetReaper.stop(),
    });
    if (options.targetBroker) {
      const broker = new TargetBroker(targets);
      targetBroker = broker;
      sources.push({
        listen: () => () => {},
        close: () => broker.close(),
      });
      await options.targetBroker(broker);
    }
    registerPrefs(rpc, backend, prefs);
    registerLayout(
      rpc,
      prefs,
      new NavigationDefault({
        hierarchy: index.hierarchy,
        scopes: (directory, repository) => {
          const summary = inbox.summaries.values.get(directory);
          if (!repository || summary?.topology?.canonicalRoot !== directory) {
            return summary?.scopes ?? [directory];
          }
          return [...inbox.summaries.values.values()].filter((row) =>
            row.topology?.canonicalRoot === directory
          ).flatMap((row) => row.scopes ?? [row.directory]);
        },
        entries: (directory) => index.catalog(directory),
        status: (id) => inbox.navigationStatus(id),
        open: (id) => inbox.sessionIsOpen(id),
        openTaskEntries: () => inbox.openTaskEntries(),
        openMark: (id) => inbox.sessionOpenMark(id),
        owner(id) {
          const owner = ownership.get(id);
          if (!owner) return instances.size === 1 ? "ready" : "pending";
          const runtime = instances.get(owner);
          if (!runtime?.publication().active()) return "unavailable";
          if (runtime.serving) return "ready";
          const status = runtime.container?.status;
          return status === "stopped" || status === "error" ||
              status === "needs-recovery"
            ? "unavailable"
            : "pending";
        },
        deleted(id) {
          const instanceID = ownership.get(id);
          return !!index.getMetadata(id)?.deleted || !!instanceID &&
              heldTranscripts.directory.generation({
                  instanceID,
                  sessionID: id,
                }) ===
                undefined;
        },
        taskDestination: (id) => inbox.taskDestination(id),
        projectTasks: (directory) => inbox.activeProjectTasks(directory),
        openedSessions: (directory, taskID) =>
          inbox.openedSessionsForProject(directory, taskID),
        taskSessions: (taskID, opened) =>
          inbox.taskSessionStructures(taskID, opened),
      }),
    );
    sources.push(
      registerFrecency(rpc, backend, frecency),
    );
    const collapsedParts = new CollapsedPartCache();
    const promptOrigins = new PromptLedgerStore(store);
    registerSessions(
      rpc,
      backend,
      (directory, tx) => inbox.activate(directory, tx),
      cfg.digest.publishrows,
      index.hierarchy,
      (roots) =>
        index.upsertCatalog(roots.filter(({ id }) => !index.getMetadata(id))),
      heldTranscripts,
      helperStartLabels,
      collapsedParts,
      (ids) => promptOrigins.originsByMessageIDs(ids),
    );
    registerSessionActions(
      rpc,
      undefined,
      undefined,
      inbox.taskCreation.prepareFork,
      (target, sessionID) => {
        const scope = target.sessionAdmission;
        if (scope?.active() && scope.owns(sessionID)) {
          heldTranscripts.store.purge({
            instanceID: scope.instanceID,
            sessionID,
          });
        }
      },
      inbox.taskCreation.forkTaskProjection,
    );
    registerSessionQueue(rpc);
    const savedBranches = new SavedBranches(store);
    const preservePromptBranch = registerSavedBranches(
      rpc,
      backend,
      savedBranches,
    );
    const promptLedger = new PromptLedger(
      rpc,
      index,
      (cause) =>
        operationDiagnostic(
          diagnostic,
          "prompt.ledger",
          crypto.randomUUID(),
          cause,
        ),
      preservePromptBranch,
    );
    registerPrompt(rpc, undefined, promptLedger);
    registerStorageReconciliation(rpc, promptLedger.storageEvidence);
    sources.push(promptLedger);
    const peerMessaging = new PeerMessagingFeature({
      rpc,
      index,
      ledger: promptLedger,
      diagnostic: (cause) => diagnostic("warn", "peer-messaging", cause),
    });
    sources.push(peerMessaging);
    await peerMessaging.start();
    const plugins = new PluginFeature({
      statePath: cfg.state.path,
      rpc,
      index,
      inbox,
      ledger: promptLedger,
      task: (id) => tasks.getMany([id])[0],
      diagnostic: (cause) => diagnostic("warn", "plugins", cause),
    });
    sources.push(
      plugins,
      plugins.catalogSource,
      plugins.controlSource,
      plugins.dataSource,
    );
    await plugins.start();
    registerProjectEdit(rpc, backend);
    registerShell(rpc);
    registerCommands(rpc);
    registerHistory(rpc, undefined, promptOrigins);
    registerTaskImages(rpc);
    registerFiles(rpc);
    registerAgents(rpc);
    registerModels(rpc);
    registerUsage(rpc);
    registerStorageUsage(rpc, { store, instances });
    registerSource(rpc);
    registerDigests(rpc, backend);
    const catalogs = registerCatalogs(
      rpc,
      backend,
      createCatalogCodecs(),
      cfg.digest.publishrows,
      index,
    );
    if (catalogs) sources.push(catalogs);
    registerResources(rpc);
    const runtimes = [...instances.values()];
    const approvals = instances.expandable || runtimes.some((owner) =>
        owner.harness.capabilities.permissions
      )
      ? new PermissionFeature(
        permissionStore,
        index,
        backend.capabilities.permissions,
        instances,
      )
      : undefined;
    if (approvals) {
      sources.push(approvals);
      approvals.startRetention({
        onError: (error) => diagnostic("warn", "permission-retention", error),
      });
    }
    rpc.observeTranscriptMarks = (changed) =>
      inbox.observeTranscriptMarks(changed);
    const manualPermissionKeys = (id: string, keys: readonly string[]) =>
      approvals?.manualPermissionKeys(id, keys) ?? keys;
    if (approvals) {
      inbox.approvalAttention(
        manualPermissionKeys,
        (changed) =>
          approvals.listen((frame) => {
            if (frame.t === "approvals") changed();
          }),
        () => approvals.pendingSessions(),
      );
    }
    approvals?.register(rpc);
    registerPermissions(
      rpc,
      backend,
      approvals &&
        ((input, operation, request, custody) =>
          approvals.reply(input, operation, request, custody)),
      requestHandles,
      approvals &&
        ((input, operation) => {
          approvals.unsettleManualStart(
            input.sessionID,
            input.requestID,
            operation,
          );
        }),
    );
    registerQuestions(rpc, backend, requestHandles);
    registerForms(rpc, backend, requestHandles);
    const forms = instances.expandable ||
        runtimes.some((owner) => owner.harness.capabilities.forms)
      ? new FormsFeature(
        backend.capabilities.forms,
        options.diagnostic ?? console.error,
        requestHandles,
      )
      : undefined;
    const requestAttention = new RequestAttention(
      index,
      (id) => {
        if (!approvals || approvals.attention(id) === "human") return false;
        const entry = index.snapshotEntry(id);
        const pending = entry?.activity?.permissions;
        if (!pending?.fresh || entry?.activityAuthority === "stale") return [];
        const eligible = new Set(
          manualPermissionKeys(id, pending.keys).map(
            (key) => index.requestID?.(id, "permission", key) ?? key,
          ),
        );
        return inbox.states.releasedPermissions(id).filter(({ id }) =>
          eligible.has(id)
        );
      },
      {
        manualPermissionKeys,
        sessionForms: (id) => forms?.sessionForms(id) ?? [],
        transcriptFinish: (id, after) => inbox.transcriptFinish(id, after),
        finishedIDs: () => inbox.retainedTerminals(),
      },
    );
    inbox.attentionSource((watermark) => requestAttention.summary(watermark));
    sources.push(requestAttention);
    rpc.attentionKinds = (id, watermark) =>
      requestAttention.attentionOf(id, watermark);
    if (forms) {
      sources.push(forms);
      inbox.locationAttention(
        () => forms.locations(),
        (changed) => forms.listen(() => changed()),
      );
    }
    registerRevert(rpc);
    options.phase?.("features-configured");
    terminals = await TerminalHost.start({
      statePath: cfg.state.path,
      dataDir: () => terminalDataDirectory(environment),
      environment,
      signal: options.signal ?? new AbortController().signal,
      publishRows: cfg.digest.publishrows,
    });
    options.phase?.("pty-handoff-complete");
    registerTerminals(rpc, terminals);
    sources.push(
      registerProviders(rpc, backend, terminals, new ProviderSignIns(store)),
    );
    const home = environment.HOME ?? "";
    const programFor = (directory: string) =>
      inbox.programs?.programForDirectory(principal(), directory);
    const imageRoots = new ImageRoots({
      templates: cfg.images.roots,
      home,
      identity: inbox.summaries.identity,
      grants: imageRootGrants,
      programFor,
    });
    const files = new LocalFiles({
      home,
      roots: imageRoots,
      deny: [
        cfg.state.path,
        ...protectedConfigPaths(cfg, environment),
      ]
        .filter((path): path is string => !!path),
      protectedPaths: () =>
        [...instances.values()].flatMap((owner) =>
          owner.descriptor.protectedLocalPaths ?? []
        ),
      containerHome: containers
        ? (id) => {
          const owner = ownership.get(id);
          return owner ? containers.containerHomeMapping(owner) : undefined;
        }
        : undefined,
    });
    const fileReads = new ReadAdmission(undefined, cfg.images.concurrency);
    const fileDirectory = async (id: string, signal: AbortSignal) =>
      (await rpc.context.sessionDirectories([id], signal))[id];
    const localFiles = new LocalFileHttp({
      files,
      limits: cfg.images,
      reads: fileReads,
      directory: fileDirectory,
      renderer: plugins.fileRendererPort(),
      staticRoot,
      theme: () => ({
        theme: prefs.get().theme,
        systemLight: prefs.get().systemLightTheme,
      }),
    });
    const inlineImages = new InlineImages({
      files,
      limits: cfg.images,
      concurrency: cfg.images.concurrency,
      reads: fileReads,
      directory: fileDirectory,
      attachment: (input, signal) => {
        const target = rpc.context.sessionTarget(input.sessionID);
        if (target.available === false) {
          throw new Error("Image owner is unavailable");
        }
        return target.harness.capabilities.images?.attachment(input, signal) ??
          Promise.resolve(null);
      },
    });
    sources.push(
      registerLocalFiles(rpc, files, inlineImages, {
        roots: imageRoots,
        grants: imageRootGrants,
        programFor,
      }),
    );
    inbox.terminalDependencies(terminals.tracking);
    terminalSockets = new TerminalMux(
      terminals,
      (id, signal) => terminalScope(rpc.context, id, signal),
      (cause) =>
        terminalTransportFailure(
          cause,
          (id, error) =>
            operationDiagnostic(diagnostic, "terminal.attach", id, error),
        ),
    );
    if (containers?.configured()) {
      drains = new ContainerDrainCoordinator({
        store: new ContainerDrainsStore(store),
        runtime: containers,
        instances,
        ownership,
        index,
        migrating: rpc.migrating,
        directory: heldTranscripts.directory,
        heldTranscripts: heldTranscripts.store,
        sessionReads: {
          for: (target) => rpc.context.sessionReads.for(target),
        },
        permissions: permissionStore,
        profileInstances: profileInstancesStore,
        promptLedger,
        requests: new Requests(store),
        forms,
        terminals: terminals.tracking,
        hydrateTarget: (instanceID, ids, signal) => {
          const bridge = digests.bridges.get(instanceID);
          if (bridge) {
            return bridge.hydrate(
              ids,
              signal ?? new AbortController().signal,
              true,
            );
          }
          return instances.get(instanceID)?.harness.core.hydrate?.(
            ids,
            signal,
          ) ?? Promise.resolve();
        },
        diagnostic,
      });
      inbox.programs?.bindDrains(drains);
      await drains.resume();
    }
    const adapterSettings = options.adapterSettings;
    let instanceLifecycle: InstanceLifecycle;
    if (adapterSettings) {
      const live = adapterSettings.live?.({
        sessions: () => index.snapshotEntries(),
        unseen: (id) => inbox.hasUnseenFinish(id),
        retainedUnseen: (owner) =>
          inbox.retainedTerminals().some((id) =>
            ownership.get(id) === owner && !index.getMetadata(id)
          ),
        pendingApproval: (id) => approvals?.hasPendingForInstance(id) ?? false,
        pendingForm: (id) => forms?.hasPendingForInstance(id) ?? false,
        draining: (id) => drains?.hasLiveDrainForInstance(id) ?? false,
      }, () => instanceLifecycle);
      sources.push(registerAdapterSettings(
        rpc,
        adapterSettings.store,
        cfg.adapters,
        adapterSettings.registrations,
        adapterSettings.applied,
        live,
      ));
    }
    const legacyTextSize = readRetiredPreference(store.connection, "textSize");
    const starting = startCore({
      cfg,
      instances,
      store,
      ownership,
      prefs,
      rpc,
      staticRoot,
      // Retired preference: only a page bootstrap seed, never a registered key.
      pageSeed:
        typeof legacyTextSize === "string" && /^\d{2,3}$/.test(legacyTextSize)
          ? { legacyTextSize }
          : undefined,
      index,
      sources,
      requestHandles,
      heldTranscripts,
      savedBranches,
      helperStartLabels,
      collapsedParts,
      originsByMessageIDs: (ids) => promptOrigins.originsByMessageIDs(ids),
      hasPendingPrompt: (id) => promptLedger.hasPending(id),
      bindRequestEffects: (coordinator, principal) =>
        promptLedger.start(coordinator, principal),
      wakeRequestEffects: (harnessID, generation) =>
        promptLedger.wake(harnessID, generation),
      requestStorageRecovered: () => promptLedger.storageRecovered(),
      projectOrder: inbox.projectOrder,
      programs: inbox.programs,
      diagnostics: options.diagnostics,
      phase: options.phase,
      diagnostic: options.diagnostic,
      signal: options.signal,
      requested: digests.requested,
      terminals: terminalSockets,
      inlineImages,
      localFiles,
      pluginAssets: plugins.assetHandler(),
      peerTransport,
      bindInstanceLifecycle: containers?.configured() || adapterSettings?.live
        ? (lifecycle) => {
          instanceLifecycle = lifecycle;
          if (containers?.configured()) containers.bind(lifecycle);
        }
        : undefined,
      prepareInstance: installStorage,
      async stopInstanceAdmission() {
        const peerClose = signingPeers.close();
        try {
          if (containers?.configured()) await containers.closeAdmission();
        } finally {
          await peerClose;
        }
      },
    });
    rollbackPrepared = undefined;
    const serving = core = await starting;
    inbox.operationAttention(
      (target) => serving.requests.operation(principal(), target),
      () => serving.requests.operationTargets(principal()),
      (changed) =>
        serving.requests.listenOperations((owner, target) => {
          if (owner === principal()) changed(target);
        }),
    );
    let stopping: Promise<void> | undefined;
    return {
      ...serving,
      get backend() {
        return serving.backend;
      },
      stop: () =>
        stopping ??= (async () => {
          const failures: unknown[] = [];
          for (
            const release of [
              () => drains?.close(),
              () => terminalSockets!.stop(),
              () => terminals!.tracking.stop(),
              () => inbox.stopDependencies(),
              () => serving.stop(),
              () => terminals!.stop(),
            ]
          ) {
            try {
              await release();
            } catch (cause) {
              failures.push(cause);
            }
          }
          if (failures.length) {
            throw new AggregateError(failures, "Application cleanup failed");
          }
        })(),
    };
  } catch (error) {
    const failures: unknown[] = [error];
    const attempt: Attempt = async (release) => {
      try {
        await release();
      } catch (failure) {
        failures.push(failure);
      }
    };
    await attempt(() => drains?.close());
    await attempt(() => terminalSockets?.stop());
    await attempt(() => terminals?.stop());
    await rollbackPrepared?.(attempt);
    await attempt(() => core?.stop());
    if (failures.length > 1) {
      throw new AggregateError(failures, "Application composition failed", {
        cause: error,
      });
    }
    throw error;
  }
}
