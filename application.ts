// SPDX-License-Identifier: LGPL-3.0-only
import { RequestHandles } from "./core/features/request-handles.ts";
import { registerTaskImages } from "./core/features/task-images.ts";
import {
  CatalogSnapshots,
  Checkouts,
  Finishes,
  Frecency,
  HeldTranscripts,
  PermissionStore,
  pluginStorageNamespace,
  PluginStore,
  Prefs,
  processStorage,
  ProgramStore,
  ProjectOrderStore,
  Projects,
  ProjectTemplates,
  readProviderSignIns,
  readRetiredPreference,
  requestReadProjections,
  SavedBranches,
  Seen,
  SigningStore,
  Tasks,
  type WriterPublication,
} from "@otk/store";
import {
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
import {
  activeProjectInventorySettled,
  hydrationCoverageSources,
} from "./core/features/inbox-hydration-coverage.ts";
import { resolveSessionInstance } from "./core/instances.ts";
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
import { registerSavedBranches } from "./core/features/saved-branches.ts";
import {
  createCatalogCodecs,
  registerCatalogs,
} from "./core/features/catalogs.ts";
import type { SectionObserver } from "./core/diagnostics.ts";
import { diagnosticsLog } from "./core/diagnostics-log.ts";
import type { ProgramContainerRuntime } from "./core/features/program-container-runtime.ts";
import { SigningBroker } from "./core/features/signing-broker.ts";
import { SigningPeers } from "./core/peers/pool.ts";
import { WebSocketPeerTransport } from "./core/peers/websocket.ts";
import { TerminalHost } from "./core/terminals/host.ts";
import { TerminalMux } from "./core/terminals/mux.ts";
import { InlineImages } from "./core/files/inline-images.ts";
import { ImageRoots } from "./core/files/image-roots.ts";
import { terminalDataDirectory } from "./core/terminals/env.ts";
import {
  registerTerminals,
  terminalScope,
  terminalTransportFailure,
} from "./core/features/terminals.ts";
import { operationDiagnostic } from "./core/requests/failures.ts";
import {
  referenceUpgradeAuthority,
  type SessionReferenceUpgrade,
} from "./core/features/session-ids.ts";
import { bindInstanceDigests } from "./core/digest/runtime.ts";
import { digestProgressSource } from "./core/features/digest-progress.ts";
import { PlacementResolver } from "./core/placement.ts";
import { unavailableContainer } from "./core/features/program-container-runtime.ts";
import type { StartupPhase } from "./core/startup-phases.ts";
import {
  openApplicationDurableStore,
  readStartupProgramContainer,
} from "./core/storage/durable-store.ts";
import { DurableRequestRepository } from "./core/requests/durable-repository.ts";
import { DurableStorageRequests } from "./core/requests/storage.ts";
import {
  sessionOwnershipReads,
  workerOwnership,
} from "./core/storage/ownership-runtime.ts";
import { bindWorkerHistory } from "./core/storage/history-runtime.ts";
import {
  workerHeldWindow,
  workerSessionDirectory,
} from "./core/storage/held-transcript-runtime.ts";
import { projectPreferenceAcks } from "./core/storage/preference-acks.ts";
import { projectInboxAcks } from "./core/storage/inbox-acks.ts";
import { inboxObserverAcks } from "./core/storage/inbox-observer-commands.ts";
import { projectCreatedSessionAcks } from "./core/features/created-session-commands.ts";
import { projectMetadataAcks } from "./core/storage/project-metadata-commands.ts";
import { projectSigningAcks } from "./core/storage/signing-commands.ts";
import { projectProgramAcks } from "./core/storage/program-acks.ts";
import { projectApprovalAcks } from "./core/features/approval-writes.ts";
import type { ApplicationWrite } from "./core/storage/durable-commands.ts";

/** Read startup policy before selecting a backend; release before serving opens storage. */
export function readProgramContainer(cfg: ServiceConfig, program: string) {
  return readStartupProgramContainer(
    cfg.state.path,
    cfg.storage.busyms,
    program,
  );
}

/** Shipped application features, independent of the selected native backend. */
export async function startApplication(
  cfg: ServiceConfig,
  instances: InstanceRegistry,
  staticRoot: string,
  options: {
    upgrades?: readonly SessionReferenceUpgrade[];
    index?: IndexStore;
    diagnostics?: SectionObserver;
    diagnostic?: DiagnosticSink;
    signal?: AbortSignal;
    sources?: readonly FrameSource[];
    environment?: Readonly<Record<string, string>>;
    programContainers?: ProgramContainerRuntime;
    phase?: StartupPhase;
    signingBroker?: (broker: SigningBroker) => Promise<void>;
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
    const layoutEpoch = crypto.randomUUID();
    const acks: ((publication: WriterPublication<ApplicationWrite>) => void)[] =
      [];
    const upgradeOwner = instances.get("host");
    const referenceAuthority = upgradeOwner &&
      referenceUpgradeAuthority(upgradeOwner);
    const writer = await openApplicationDurableStore({
      statePath: cfg.state.path,
      busyms: cfg.storage.busyms,
      layoutEpoch,
      referenceAuthority,
      reads(queries) {
        const prefs = new Prefs(queries, prefsOptions);
        const frecency = new Frecency(queries, frecencyOptions);
        acks.push(projectPreferenceAcks({ layoutEpoch }, prefs, frecency));
        return {
          queries,
          prefs,
          frecency,
          ownership: sessionOwnershipReads(queries),
          requests: requestReadProjections(queries),
          held: new HeldTranscripts(queries),
          tasks: new Tasks(queries),
          seen: new Seen(queries),
          projects: new Projects(queries),
          finishes: new Finishes(queries),
          programs: new ProgramStore(queries),
          order: new ProjectOrderStore(queries),
          signing: new SigningStore(queries),
          templates: new ProjectTemplates(queries),
          checkouts: new Checkouts(queries),
          pluginStorage: new PluginStore(queries),
          catalogSnapshots: new CatalogSnapshots(queries),
          savedBranches: new SavedBranches(queries),
          approvals: new PermissionStore(queries),
          promptLedger: PromptLedger.readProjection(queries, cfg.state.path),
        };
      },
      apply(publication) {
        for (const ack of acks) ack(publication);
        return undefined;
      },
    });
    closePreparedStorage = () => writer.close();
    const {
      queries,
      prefs,
      frecency,
      tasks,
      seen,
      projects,
      finishes,
      programs,
      order,
      signing,
      templates,
      checkouts,
      pluginStorage,
      catalogSnapshots,
    } = writer.read;
    options.phase?.("otk-store-open-migrated");
    const index = options.index ?? new IndexStore();
    const ownership = workerOwnership(writer, diagnostic);
    const releaseHistory = bindWorkerHistory(
      index,
      writer,
      ownership,
      finishes,
    );
    closePreparedStorage = () => {
      releaseHistory();
      return writer.close();
    };
    const heldTranscripts = new HeldTranscriptWindow(
      writer.read.held,
      workerHeldWindow(writer),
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
    if (digests.bridges.size) sources.push(digestProgressSource(digests));
    sources.push({ listen: () => () => {}, close: digests.close });
    const backend = instance.harness;
    const requestHandles = new RequestHandles(instances);
    index.requestID = (session, kind, id) =>
      requestHandles.observedID(index.sessionInstance(session), kind, id);
    options.signal?.throwIfAborted();
    for (const upgrade of options.upgrades ?? []) {
      const owner = instances.get(upgrade.owner);
      if (
        owner?.descriptor.upgradeOwner !== upgrade.owner ||
        owner.descriptor.kind !== upgrade.kind
      ) continue;
      if (!upgrade.runDurable || !referenceAuthority) {
        throw new Error(`Missing worker reference upgrade for ${upgrade.kind}`);
      }
      await upgrade.runDurable({
        queries,
        authority: referenceAuthority,
        write: (input) =>
          writer.execute({ name: "sessionReferenceUpgrade", input }),
      }, owner);
      options.signal?.throwIfAborted();
    }
    options.phase?.("reference-upgrades-complete");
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
    const installStorage = async (owner: typeof instance): Promise<void> => {
      if (owner.harness.storage && !owner.harness.durableStorage) {
        throw new Error(
          `Missing durable plugin storage for ${owner.descriptor.id}`,
        );
      }
      const id = owner.descriptor.id;
      const namespace = pluginStorageNamespace(owner.descriptor);
      const read = pluginStorage.scope(namespace);
      await owner.harness.durableStorage?.({
        get: read.get,
        scan: read.scan,
        async batch(operations) {
          await writer.execute({
            name: "pluginStorage.batch",
            input: {
              namespace,
              operations: operations.map((op) =>
                op.op === "put"
                  ? { kind: "put", key: op.key, value: op.value }
                  : { kind: "remove", key: op.key }
              ),
            },
          });
        },
      });
      owner.harness.catalogSnapshots?.({
        read(directory, kind) {
          const saved = catalogSnapshots.read(id, directory, kind);
          return saved === undefined ? undefined : JSON.parse(saved);
        },
        async save(directory, kind, value) {
          await writer.execute({
            name: "catalogSnapshots.save",
            input: {
              instance: id,
              directory,
              kind,
              payload: JSON.stringify(value),
            },
          });
        },
      });
    };
    await installStorage(instance);
    options.signal?.throwIfAborted();
    const rpc = new RpcRegistry(
      () => instances.default.harness,
      undefined,
      digests.interactive,
      (id) => index.getMetadata(id),
      processStorage,
      writer.read.requests,
    );
    const principal = () => cfg.auth.username.toLowerCase() || "local";
    await writer.execute({
      name: "seen.upgradeOpened",
      input: { user: principal() },
    });
    await writer.execute({ name: "signing.installation", input: undefined });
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
    }, {
      async enroll(input) {
        return (await writer.execute({ name: "signing.peers.enroll", input }))
          .value.accepted;
      },
      async disconnect(id) {
        await writer.execute({
          name: "signing.peers.disconnect",
          input: { id },
        });
      },
    });
    const inbox = new InboxFeature(
      {
        projects,
        programs,
        order,
        signing: holder,
        signingPeers,
        tasks,
        seen,
        finishes,
        templates,
        checkouts,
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
      writer.read.requests,
      digests.projectEvidence && {
        read: digests.projectEvidence,
        diagnostic: (error) =>
          diagnostic("warn", "project Git evidence", error),
      },
      {
        execute: (command, lane) => writer.execute(command, lane),
        diagnostic: (error) => diagnostic("warn", "Inbox storage", error),
      },
    );
    const metadataAck = projectMetadataAcks(projects);
    const observerAck = inboxObserverAcks(projects, tasks, finishes);
    const programAck = projectProgramAcks(programs, order, signing);
    const signingAck = projectSigningAcks(signing);
    const approvalAck = projectApprovalAcks(writer.read.approvals);
    acks.push(
      projectInboxAcks(
        tasks,
        seen,
        (user, echo) => inbox.publishOpened(user, echo),
      ),
      projectCreatedSessionAcks(tasks, seen, projects),
      function applyApplicationAck(publication) {
        switch (publication.name) {
          case "permission.auto":
          case "permission.project.set":
          case "permission.clear":
          case "permission.activity.start":
          case "permission.activity.finish":
            return approvalAck(publication);
          case "projectOrderAdmission":
            return inbox.applyProjectOrder(publication.value);
          case "projects.inactive":
          case "inbox.observeActivity":
            return observerAck(publication);
          case "projects.visit":
          case "projects.discover":
          case "projects.reactivate":
          case "projects.materialize":
            return metadataAck(publication);
          case "projects.move":
            for (const change of publication.value.order) {
              order.publishCommitted(change);
            }
            break;
          case "projects.templates":
            for (const change of publication.value.changes) {
              templates.publishCommitted(change);
            }
            break;
          case "execution.set":
          case "execution.paths.edit":
          case "programs.create":
          case "programs.rename":
          case "programs.move":
          case "programs.container":
          case "programs.delete":
          case "programs.assign":
          case "programs.auto":
          case "programs.unassign":
          case "programs.reconcile":
            return programAck(publication);
          case "signing.set":
          case "signing.volunteer":
          case "signing.peers.add":
          case "signing.peers.remove":
          case "signing.peers.accept":
          case "signing.peers.enroll":
          case "signing.peers.disconnect":
            return signingAck(publication);
        }
      },
    );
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
            if (desired?.mode === "container") {
              return await containers.start(
                desired,
                (id) => execution?.pinInstance?.(id),
              );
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
      }),
    );
    sources.push(
      registerFrecency(rpc, backend, frecency),
    );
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
      inbox,
    );
    registerSessionActions(
      rpc,
      undefined,
      undefined,
      inbox.taskCreation.prepareFork,
      (target, sessionID) => {
        const scope = target.sessionAdmission;
        if (scope?.active() && scope.owns(sessionID)) {
          return heldTranscripts.lifetime({
            instanceID: scope.instanceID,
            sessionID,
          }, true);
        }
      },
    );
    const preservePromptBranch = registerSavedBranches(
      rpc,
      backend,
      writer.read.savedBranches,
      writer,
    );
    const promptLedger = await PromptLedger.openDurable(
      rpc,
      index,
      {
        read: writer.read,
        execute: (command, lane) => writer.execute(command, lane),
        statePath: cfg.state.path,
      },
      (cause) =>
        operationDiagnostic(
          diagnostic,
          "prompt.ledger",
          crypto.randomUUID(),
          cause,
        ),
      preservePromptBranch,
    );
    acks.push((publication) => promptLedger.applyAcknowledged(publication));
    registerPrompt(rpc, undefined, (id) => promptLedger.stopPending(id));
    registerStorageReconciliation(
      rpc,
      promptLedger.storageEvidence,
      writer.read.requests,
    );
    sources.push(promptLedger);
    registerProjectEdit(rpc, backend);
    registerShell(rpc);
    registerCommands(rpc);
    registerHistory(rpc);
    registerTaskImages(rpc);
    registerFiles(rpc);
    registerAgents(rpc);
    registerModels(rpc);
    registerUsage(rpc);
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
        writer.read.approvals,
        index,
        backend.capabilities.permissions,
        instances,
        writer,
      )
      : undefined;
    if (approvals) sources.push(approvals);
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
      },
    );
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
    inbox.configureHydration({
      inventoryComplete: () => activeProjectInventorySettled(instances),
      coverage: {
        sources: hydrationCoverageSources(
          index,
          ownership,
          (id) => {
            const runtime = instances.get(id);
            if (runtime && !runtime.initialInventoryPending) return runtime;
          },
          (id) => {
            const owner = ownership.get(id);
            if (
              owner !== undefined &&
              !instances.get(owner)?.publication().active()
            ) return;
            return resolveSessionInstance(instances, ownership, id);
          },
        ),
        scheduleBackground: (...args) => {
          // startCore binds the serving coordinator before admitting requests.
          const schedule = rpc.context.scheduleBackground;
          if (!schedule) throw new Error("Missing hydration read admission");
          return schedule(...args);
        },
      },
      attention: requestAttention,
    });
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
      registerProviders(rpc, backend, terminals, {
        methods: (instance, provider) =>
          readProviderSignIns(queries, instance, provider),
        async record(instance, provider, method) {
          await writer.execute({
            name: "providerSignIns.record",
            input: { instance, provider, method },
          });
        },
      }),
    );
    const home = environment.HOME ?? "";
    const files = new LocalFiles({
      home,
      roots: new ImageRoots({
        templates: cfg.images.roots,
        home,
        identity: inbox.summaries.identity,
      }),
      deny: [
        cfg.state.path,
        ...protectedConfigPaths(cfg, environment),
      ]
        .filter((path): path is string => !!path),
      protectedPaths: () =>
        [...instances.values()].flatMap((owner) =>
          owner.descriptor.protectedLocalPaths ?? []
        ),
    });
    const inlineImages = new InlineImages({
      files,
      limits: cfg.images,
      concurrency: cfg.images.concurrency,
      directory: async (id, signal) =>
        (await rpc.context.sessionDirectories([id], signal))[id],
      attachment: (input, signal) => {
        const target = rpc.context.sessionTarget(input.sessionID);
        if (target.available === false) {
          throw new Error("Image owner is unavailable");
        }
        return target.harness.capabilities.images?.attachment(input, signal) ??
          Promise.resolve(null);
      },
    });
    registerLocalFiles(rpc, files, inlineImages);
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
    const legacyTextSize = readRetiredPreference(queries, "textSize");
    // An injected index can already hold retained rows. Materialize their rank
    // before binding the server; live rows use the index dependency instead.
    if (index.snapshotEntries().length) await inbox.ready();
    const starting = startCore({
      cfg,
      instances,
      durable: {
        ownership,
        availability: processStorage,
        receipts: new DurableStorageRequests(
          new DurableRequestRepository(writer),
        ),
        async close() {
          try {
            await inbox.close();
          } finally {
            await closePreparedStorage!();
          }
        },
      },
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
      directoryWrites: workerSessionDirectory(writer),
      helperStartLabels,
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
      peerTransport,
      bindInstanceLifecycle: containers?.configured()
        ? (lifecycle) => containers.bind(lifecycle)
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
      stop: () =>
        stopping ??= (async () => {
          const failures: unknown[] = [];
          for (
            const release of [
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
