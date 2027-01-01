// SPDX-License-Identifier: LGPL-3.0-only
/** The client's composition: every framework-free owner the shell binds,
 * built from one client environment and one state factory. A UI binding (the
 * Solid shell) or a test constructs it, binds to its owners and disposes it;
 * browser-only capabilities arrive as injected ports. */
import {
  type ClientRequestPolicy,
  errorMessage,
  randomID,
  type ServerFrame,
  type UserMessage,
} from "@otk/protocol";
import { type BranchHistory, connectBranchHistory } from "./branch-history.ts";
import {
  browserStorage,
  browserStorageNotice,
  onBrowserStorageUnavailable,
  tryStorageOperation,
} from "./browser-storage.ts";
import type { ClientEnvironment } from "./environment.ts";
import type { ConnectionOptions } from "./connection.ts";
import { createCurrentClient, type CurrentClient } from "./current.ts";
import {
  createDesktopBridge,
  type DesktopBridge,
  type DesktopPort,
} from "./desktop-bridge.ts";
import {
  type Disclosures,
  permissionActivityDisclosureScope,
} from "./disclosure.ts";
import { createDraftLocationStore } from "./draft-attention.ts";
import { createDrafts, type DraftRecovery, type Drafts } from "./drafts.ts";
import {
  operationFailure,
  operationNotice,
  type OperationReportPort,
} from "./failure-features.ts";
import { type ClientIndex, createIndex, sessionKey } from "./index.ts";
import { createInputGuard, type InputGuard } from "./input-guard.ts";
import type { NavigationEnvironment } from "./navigation.ts";
import { createProjectRename, type ProjectRename } from "./project-rename.ts";
import { createLegacySendUpgrade } from "./prompt-record-legacy.ts";
import {
  createPromptReloadReconciliation,
  durableSends,
} from "./prompt-record.ts";
import { createReload, keyedReload, type Reload } from "./reload.ts";
import { RequestFailure } from "./failures.ts";
import { claimUpgrade, upgradeSpent } from "./server-continuity.ts";
import {
  createServerResources,
  type ServerResources,
} from "./server-resources.ts";
import type { ModelCatalogConnection } from "./model-catalog.ts";
import {
  type ClientSession,
  createSession,
  type Selection,
} from "./session.ts";
import {
  createSessionActions,
  type SessionActions,
} from "./session-actions.ts";
import { sessionFrameObserver } from "./session-frames.ts";
import { createSessionRename, type SessionRename } from "./session-rename.ts";
import { createSessionRevert, type SessionRevert } from "./session-revert.ts";
import {
  type ClientSidecars,
  createSidecars,
  LOCAL_SIDECAR,
} from "./sidecars.ts";
import { createReactions } from "./reactions.ts";
import {
  branchSelectionReaction,
  historyNeighborsReaction,
  modelCatalogReaction,
  paneObservationReaction,
  renameObservationReaction,
  selectedRun,
  tabSyncReaction,
  transcriptScopeReaction,
  viewObservationReaction,
  viewReading,
} from "./shell-reactions.ts";
import {
  type ConfirmActionOptions,
  conversationPane,
  createShellNavigation,
  type ShellNavigation,
} from "./shell-navigation.ts";
import type { StateFactory } from "./state.ts";
import { connectStorageReconciliation } from "./storage-reconciliation.ts";
import {
  createTranscriptScopes,
  type TranscriptScopes,
} from "./transcript-scopes.ts";

export interface ClientRuntimeOptions {
  /** Plain `createState` for tests and stories, `solidState` in the shell. */
  factory: StateFactory;
  api: URL;
  build?: string;
  policy?: ClientRequestPolicy;
  reportOperation: OperationReportPort;
  confirm(message: string, options?: ConfirmActionOptions): Promise<boolean>;
  forkReplyTime(at: number): string;
  openExecutionSettings?: Parameters<
    typeof createServerResources
  >[0]["openExecutionSettings"];
  promptCommitted?(message: UserMessage): void;
  sendNotice?: Parameters<typeof createSessionActions>[0]["sendNotice"];
  /** The single disclosure owner, built once resources and storage exist. */
  disclosures(ports: {
    resources: ServerResources;
    storage: Storage | null;
  }): Disclosures;
  /** Retire a transcript scope's Work selection (the shell's Work panel). */
  retireTranscriptScope(scope: string): void;
  /** Live page presence; navigation gates finish acknowledgement on it. */
  presence(): { focused: boolean; visible: boolean };
  /** Presence changes (focus, visibility, an interaction with unseen work);
   * each wakes the view observation. */
  observePresence?(listener: () => void): () => void;
  /** Acknowledge accepted state after the UI's render opportunity. */
  afterRender?: ConnectionOptions["afterRender"];
  /** Leave and reload the page once the checkpoint is written. */
  reloadPage(): void;
  /** Hand an unreadable tab checkpoint to the user as a file. */
  exportCheckpoint(filename: string, raw: string): void;
  /** The desktop app around this page; omitted in an ordinary browser. */
  desktop?: DesktopPort;
  /** Page history and location; omitted means the browser page's own. */
  history?: NavigationEnvironment;
  /** Network boundaries; omitted means the page's own WebSocket and fetch. */
  transport?: Pick<ConnectionOptions, "socket" | "fetcher"> & {
    discoveryFetch?: typeof fetch;
  };
}

export interface ClientRuntime {
  readonly environment: ClientEnvironment;
  /** The environment's local storage area as resolved at construction. */
  readonly storage: Storage | null;
  readonly index: ClientIndex;
  readonly resources: ServerResources;
  readonly sidecars: ClientSidecars;
  readonly disclosures: Disclosures;
  readonly session: ClientSession;
  /** The model catalog connection facts of a selected session. */
  catalogConnection(target: Selection): ModelCatalogConnection;
  readonly drafts: Drafts;
  readonly reload: Reload;
  readonly current: CurrentClient;
  readonly branchHistory: BranchHistory;
  readonly actions: SessionActions;
  readonly rename: SessionRename;
  readonly projectRename: ProjectRename;
  readonly revert: SessionRevert;
  readonly guard: InputGuard;
  readonly navigation: ShellNavigation;
  /** Present only inside the desktop app. */
  readonly desktop?: DesktopBridge;
  readonly transcriptScopes: TranscriptScopes;
  deletedRecoveries(target: Selection): readonly DraftRecovery[];
  /** Release every subscription and listener the runtime holds. */
  dispose(): void;
}

/** One disposal scope: releases run once, in registration order. */
function disposalScope() {
  const releases: (() => void)[] = [];
  let disposed = false;
  return {
    add(release: void | (() => void)) {
      if (release) releases.push(release);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const release of releases.splice(0)) release();
    },
  };
}

/** Compose the client the shell binds, in the shell's construction order. */
export function createClientRuntime(
  environment: ClientEnvironment,
  o: ClientRuntimeOptions,
): ClientRuntime {
  const scope = disposalScope();
  // Decision reactions re-read after any store this runtime builds changes;
  // they stop before the owners they observe are released.
  const reactions = createReactions();
  scope.add(reactions.dispose);
  const factory = reactions.watch(o.factory);
  const area = (kind: "localStorage" | "sessionStorage") =>
    browserStorage(kind, environment);
  const index = createIndex(factory);
  const storage = area("localStorage");
  scope.add(onBrowserStorageUnavailable(
    (unavailable) =>
      o.reportOperation(
        operationNotice("error", browserStorageNotice(unavailable), {
          severity: "quiet",
        }),
      ),
    environment,
  ));
  const refs: { drafts?: Drafts; navigation?: ShellNavigation } = {};
  const draftLocations = createDraftLocationStore({
    activeKeys: () => refs.drafts?.unsentKeys() ?? [],
    onRestore: () => resources.syncDraftAttention?.("historical"),
  });
  const resources = createServerResources({
    index,
    factory,
    error: (error) => navigation.fail(error),
    reportOperation: o.reportOperation,
    approvalStorage: storage,
    draftAttention: {
      unsentKeys: (id) => refs.drafts?.unsentKeys(id) ?? [],
      location: (key) => draftLocations.get(key),
      rememberLocation: (key, location) => draftLocations.set(key, location),
      pruneLocations: (sidecarId, activeKeys) =>
        draftLocations.prune(new Set(activeKeys), sessionKey(sidecarId, "")),
      pendingDrafts: () =>
        refs.navigation?.taskNavigation.allWaiting?.().map((item) => ({
          id: item.id,
          sidecarId: item.target.sidecarId,
          directory: item.target.directory,
          kind: item.target.kind,
          taskID: item.target.kind === "task" ? item.target.taskID : undefined,
          phase: item.phase,
        })) ?? [],
    },
    // Each server's cache keeps its principal in this environment's local
    // area and dates entries by its clock (the page database stays the
    // cache's own; without one it caches nothing).
    localCacheOptions: () => ({
      principalStore: storage,
      environment,
      now: environment.now,
    }),
    layoutStorage: {
      key: `otk.pending-layout.v1:${o.api.href}`,
      area: area("sessionStorage"),
      chrome: {
        key: `otk.shell-layout.v1:${o.api.href}`,
        area: storage,
      },
      diagnostic: (cause) =>
        o.reportOperation(operationFailure(cause, {
          facts: {
            actionLabel: "Keeping layout choices across reload",
            reason: errorMessage(cause),
          },
        })),
    },
    openExecutionSettings: o.openExecutionSettings,
    retirePermissionActivityDisclosures: (id) =>
      disclosures.retire({ scope: permissionActivityDisclosureScope(id) }),
    sidecars: (receive, instanceProfile) =>
      createSidecars(receive, {
        storage,
        instanceProfile,
        discoveryFetch: o.transport?.discoveryFetch,
        connection: {
          api: o.api,
          page: { build: o.build },
          policy: o.policy,
          requests: { reconcileStorage: true },
          reload: (spend) => reload.run(spend),
          // A build or protocol change on this page's server upgrades in
          // place once; the reload keeps drafts and held Sends (addendum 6).
          autoUpgrade: {
            spent: (key) =>
              upgradeSpent(
                area("sessionStorage"),
                `otk.auto-upgrade.v1:${o.api.href}`,
                key,
              ),
            spend: (key) =>
              claimUpgrade(
                area("sessionStorage"),
                `otk.auto-upgrade.v1:${o.api.href}`,
                key,
              ),
          },
          retireRequestDisclosures: (scope) => disclosures.retire({ scope }),
          afterRender: o.afterRender,
          environment,
          ...(o.transport?.socket ? { socket: o.transport.socket } : {}),
          ...(o.transport?.fetcher ? { fetcher: o.transport.fetcher } : {}),
        },
        sessionTitle: (sidecarId, sessionID) =>
          resources.sessionTitle?.(sidecarId, sessionID),
      }, factory),
  });
  const { sidecars, entry } = resources;
  const disclosures = o.disclosures({ resources, storage });
  const catalogConnection = (target: Selection): ModelCatalogConnection => ({
    key: resources.connectionKey(target.sidecarId),
    connected: resources.linked(target.sidecarId, target.sessionID),
    available: resources.declares(
      target.sidecarId,
      "models",
      target.sessionID,
    ),
  });
  const session = createSession(
    (id) => sidecars.connection(id),
    entry,
    factory,
    catalogConnection,
    undefined,
    (id) => resources.indexChanges(id),
    (target, directory) =>
      resources.declares(target.sidecarId, "catalogs", target.sessionID)
        ? {
          directory: resources.directoryCatalog(
            target.sidecarId,
            directory,
            target.sessionID,
          ),
          frecency: resources.frecencyCatalog(target.sidecarId, directory),
        }
        : undefined,
    (id) => resources.inbox(id).entities,
    disclosures,
    o.retireTranscriptScope,
    o.reportOperation,
    (id) => resources.localCache?.(id),
    (target, owner) =>
      resources.rememberSessionOwner(target.sidecarId, target.sessionID, owner),
    resources.projectReleased,
    (target) =>
      resources.retainSessionReference(target.sidecarId, target.sessionID),
    environment,
  );
  scope.add(resources.observe({
    projects: (id) => session.transcripts.projectsChanged(id),
  }));
  const hasServer = (id: string) =>
    sidecars.state.list.some((server) => server.id === id);
  const tabStorage = area("sessionStorage");
  let attachmentScope = randomID();
  tryStorageOperation(
    () => {
      if (!tabStorage) return;
      const key = `otk.reload-files.v1:${o.api.href}`;
      const stored = tabStorage.getItem(key);
      if (stored) attachmentScope = stored;
      else tabStorage.setItem(key, attachmentScope);
    },
    "sessionStorage",
    environment,
  );
  const drafts = createDrafts(factory, {
    scope: attachmentScope,
    savePrompts(records) {
      reload.writeInput("prompts", records);
    },
    durablePrompts: durableSends(
      area("localStorage"),
      `otk.held-sends.v1:${o.api.href}:`,
    ),
    onDrop: (key) => draftLocations.delete(key),
    unavailable(file) {
      navigation.fail(
        new RequestFailure({
          code: "draft.attachment-reload",
          diagnosticID: file.attachment,
          retry: "none",
          facts: {
            actionLabel: "Keeping draft attachment across reload",
            reason:
              `${file.name} could not be kept for reload. Draft text is retained.`,
            recovery:
              "If you already reloaded, attach the file again before sending.",
          },
        }),
      );
    },
  });
  refs.drafts = drafts;
  scope.add(drafts.subscribe(() => resources.syncDraftAttention?.("live")));
  const reload = createReload({
    factory,
    key: `otk.reload.v1:${o.api.href}`,
    storage: tabStorage,
    files: drafts.reloadFiles,
    navigate: () => o.reloadPage(),
    owners: {
      drafts,
      ...(drafts.promptReload ? { prompts: drafts.promptReload } : {}),
      "draft-locations": draftLocations,
      connections: keyedReload({
        ids: () => sidecars.state.list.map(({ id }) => id),
        snapshot(id) {
          const { attention, requests } = sidecars.connection(id);
          return {
            id,
            attention: attention.snapshot(),
            requests: requests.snapshot(),
          };
        },
        restore({ id, attention, requests }) {
          const connection = sidecars.connection(id);
          connection.attention.restore(attention);
          connection.requests.restore(requests);
        },
      }),
    },
  });
  scope.add(reload.observeInput("prompts", drafts.subscribe));
  let retireQuarantine: void | (() => void);
  function publishQuarantine() {
    retireQuarantine?.();
    const saved = reload.quarantined();
    retireQuarantine = saved && o.reportOperation(operationNotice(
      "warning",
      "Unreadable tab checkpoint saved separately",
      {
        cause: new Error("Unreadable tab checkpoint"),
        occurrence: saved.id,
        facts: {
          reason:
            "You can keep editing. Export the saved data before discarding it if you want a copy.",
        },
        recover: {
          label: "Export",
          run: () => saved.exportTo(o.exportCheckpoint),
        },
        discard: {
          label: "Discard",
          run() {
            saved.discard();
            publishQuarantine();
          },
        },
      },
    ));
  }
  void reload.ready.then(publishQuarantine);
  scope.add(() => retireQuarantine?.());
  let retireInputFailure: void | (() => void);
  function publishInputSaveFailure() {
    retireInputFailure?.();
    const failure = reload.failure();
    retireInputFailure = failure && o.reportOperation(operationFailure(
      new Error(failure.reason),
      { recover: { label: "Retry", run: failure.retry } },
    ));
  }
  scope.add(reload.subscribe(publishInputSaveFailure));
  scope.add(() => retireInputFailure?.());
  scope.add(environment.lifecycle.onPageExit((event) => {
    try {
      reload.checkpoint();
    } catch (cause) {
      console.error("Reload checkpoint diagnostic", cause);
      event.preventDefault();
      (event as BeforeUnloadEvent).returnValue = "";
    }
  }));
  // A phone can discard a hidden page without ever sending pagehide.
  scope.add(
    environment.lifecycle.onPageHide?.(() => {
      session.transcripts.flushCache();
    }),
  );
  scope.add(environment.lifecycle.onVisibilityChange(() => {
    if (environment.lifecycle.visibility() === "hidden") {
      session.transcripts.flushCache();
    }
  }));
  const current = createCurrentClient(
    () => session.state.selection,
    (id) => sidecars.connection(id),
  );
  const branchHistory = connectBranchHistory({
    reportOperation: o.reportOperation,
    storage,
    drafts,
    factory,
    api: o.api,
    resources,
    transcripts: session.transcripts,
    attachments: (parts, origin) => actions.attachments(parts, origin),
  });
  const actions = createSessionActions({
    promptCommitted: o.promptCommitted,
    reportOperation: o.reportOperation,
    sendNotice: o.sendNotice,
    keepQuestionText: (target, text) =>
      drafts.appendText(sessionKey(target.sidecarId, target.sessionID), text),
    resources,
    session,
    current,
    drafts,
    prompts: drafts.prompts,
    recallRecords: drafts.recallRecords,
    takeRecalledPrompt: (target, prompt, remove, stop) =>
      drafts.recall(
        sessionKey(target.sidecarId, target.sessionID),
        prompt,
        new Set(),
        reload.persist,
        remove,
        stop,
      ),
    branchHistory,
    revertReady: (target) => revert.ready(target),
    factory,
  });
  const rename = createSessionRename({
    rename: actions.rename,
    pendingWrites: actions.pendingWrites,
    reportOperation: o.reportOperation,
    title: (target) =>
      resources.sessionTitle?.(target.sidecarId, target.sessionID),
    deleted: (target) =>
      !!resources.entry(target.sidecarId, target.sessionID)?.deleted,
    factory,
  });
  reload.register("rename", rename);
  const projectRename = createProjectRename({
    update: (target, name) => resources.updateProject(target, { name }),
    reportOperation: o.reportOperation,
    factory,
  });
  reload.register("project-rename", projectRename);
  reload.register("server-addition", {
    snapshot: () => sidecars.state.addition,
    restore(value) {
      if (value) sidecars.editAdd?.(value as { url: string; label: string });
    },
  });
  const revert = createSessionRevert({
    reportOperation: o.reportOperation,
    session,
    actions,
    drafts,
    branchHistory,
    storage,
    server: (target) =>
      new URL(resources.server(target.sidecarId)?.baseUrl || o.api.href, o.api)
        .href,
    status: {
      working: actions.working,
      subscribe: (listener) =>
        resources.observe({
          frame: () => listener(),
          removed: () => listener(),
        }),
    },
    factory,
  });
  const guard = createInputGuard({
    drafts,
    key: actions.key,
    retain: () =>
      session.state.view === "deleted" || !!actions.selectedEntry()?.deleted,
    retention: () => {
      const target = session.state.selection;
      if (!target) return;
      return sidecars.connection(target.sidecarId).attention.retention(
        target.sessionID,
        (id) => resources.entry(target.sidecarId, id),
      );
    },
    transferDeleted: (park) => {
      const target = session.state.selection;
      if (!target) return;
      sidecars.connection(target.sidecarId).attention.transferDeleted(
        target.sessionID,
        (id) => resources.entry(target.sidecarId, id),
        park,
      );
    },
    confirm: o.confirm,
  });
  const navigation = createShellNavigation({
    resources,
    actions,
    guard,
    drafts,
    session,
    factory,
    presence: o.presence,
    confirm: o.confirm,
    forkReplyTime: o.forkReplyTime,
    reportOperation: o.reportOperation,
    environment: o.history,
    clientEnvironment: environment,
  });
  refs.navigation = navigation;
  reload.register("helper-composer", navigation.composerReload);
  reload.register("draft-sessions", navigation.draftReload);
  const reconciliation = connectStorageReconciliation(sidecars);
  // Sends an older version saved become prompt records, which the prompt
  // reconciliation below resolves by native evidence (D123).
  const legacySends = createLegacySendUpgrade(() => drafts.prompts);
  scope.add(reload.register("send-lifecycle", legacySends.sends));
  scope.add(reload.register("transcripts", legacySends.transcripts));
  function onStorageFrame(id: string, frame: ServerFrame) {
    if (frame.t !== "welcome") return;
    void reconcileStorage(id).catch(navigation.fail);
  }
  async function reconcileStorage(id: string) {
    await reload.ready;
    await reconciliation.welcome(id);
  }
  scope.add(resources.observe({ frame: onStorageFrame }));
  function reconcileRemovedServers() {
    reconciliation.reconcileRemoved(hasServer);
  }
  const reloadPrompts = createPromptReloadReconciliation({
    snapshot: () => drafts.prompts?.snapshot() ?? [],
    current: (id) => drafts.prompts?.get(id),
    project(target, record) {
      if (hasServer(target.sidecarId)) {
        actions.projectRestoredPrompt(target, record);
      }
    },
    deleted(target, record) {
      actions.ledger(target).clearLocal(record.messageID);
    },
    orphan(target, record) {
      drafts.prompts?.parkOrphan(
        record,
        resources.entry(target.sidecarId, target.sessionID)?.title ??
          (hasServer(target.sidecarId)
            ? "a deleted session"
            : "a removed server"),
      );
      if (hasServer(target.sidecarId)) {
        actions.ledger(target).clearLocal(record.messageID);
      }
    },
    restore: restorePromptFromStorage,
  });
  scope.add(reconciliation.register("prompts", reloadPrompts));
  // Sends an older version saved join the prompt records once the reload can
  // write them, before the prompt owner reads its records for evidence.
  // Same hop as the read: storage reconciliation after a welcome must see
  // the adopted records.
  void reload.ready.then(() => {
    upgradeLegacySends();
    reloadPrompts.read();
    resources.syncDraftAttention?.("historical");
  });
  void reload.ready.then(reconcileRemovedServers).catch(navigation.fail);
  function upgradeLegacySends() {
    drafts.adoptLegacySends();
    legacySends.adopt();
  }
  function restorePromptFromStorage(
    ...args: Parameters<SessionActions["restorePrompt"]>
  ) {
    void actions.restorePrompt(...args).catch(navigation.fail);
  }
  const transcriptScopes = createTranscriptScopes({ resources, session });
  scope.add(() => {
    navigation.stop();
    transcriptScopes.stop();
    actions.dispose();
  });
  // After the runtime's own observers, so the session reads what they settled.
  scope.add(resources.observe(sessionFrameObserver(session)));
  let presence = 0;
  scope.add(
    o.observePresence?.(() => {
      presence++;
      reactions.notify();
    }),
  );
  // First, so the view observation below sees the committed pane.
  reactions.add(paneObservationReaction({
    session: () =>
      conversationPane({
        settings: navigation.state.settings,
        status: resources.server(LOCAL_SIDECAR)?.status,
        pane: () => navigation.pane(),
      }).session,
    observe: (selected) => navigation.observePane(selected),
  }));
  reactions.add(modelCatalogReaction({
    selection: () => session.state.selection,
    connection: catalogConnection,
    connect: () => session.models?.connect(),
  }));
  reactions.add(renameObservationReaction({
    editing: () => rename.state.editing,
    entry: (target) => resources.entry(target.sidecarId, target.sessionID),
    observe: () => rename.observe(),
  }));
  reactions.add(historyNeighborsReaction({
    history: () => navigation.state.history,
    neighbors: resources.historyNeighbors,
  }));
  reactions.add(branchSelectionReaction({
    selection: () => session.state.selection,
    select: (target) => branchHistory.select(target),
  }));
  reactions.add(transcriptScopeReaction({
    navigation: () => navigation.state,
    selection: () => session.state.selection,
    update: (value) => transcriptScopes.update(value),
  }));
  reactions.add(viewObservationReaction({
    read: () =>
      viewReading({
        presence,
        navigation: navigation.state,
        viewingLive: branchHistory.viewingLive(),
        selection: session.state.selection,
        info: () => actions.info(),
        selectedEntry: () => actions.selectedEntry(),
        loading: session.state.loading,
        connected: (sidecar) => resources.connected(sidecar),
        run: (selected) => selectedRun(resources.entities, selected),
      }),
    observe: (view) => navigation.observeView(view),
  }));
  reactions.add(tabSyncReaction({
    project: () => navigation.state.project,
    snapshot: (p) => resources.tabSnapshot(p),
    selection: () => session.state.selection,
    sync: (p, input, selected) => resources.syncTabs(p, input, selected),
  }));
  reactions.add({
    read: () =>
      JSON.stringify(
        navigation.taskNavigation.allWaiting?.().map((item) => [
          item.id,
          item.phase,
          item.target.sidecarId,
          item.target.directory,
          item.target.kind,
          item.target.kind === "task" ? item.target.taskID : undefined,
        ]) ?? [],
      ),
    apply: () => {
      resources.syncDraftAttention?.("live");
    },
  });
  const desktop = o.desktop && createDesktopBridge({
    port: o.desktop,
    resources,
    project: () => navigation.state.project,
  });
  if (desktop) {
    reactions.add({ read: desktop.snapshot, apply: desktop.publish });
  }
  // Last: everything above reads or borrows from these two. A UI binding may
  // have stopped them already.
  scope.add(() => {
    session.stop();
    resources.stop();
  });
  const deletedRecoveries: ClientRuntime["deletedRecoveries"] = (target) => {
    const key = sessionKey(target.sidecarId, target.sessionID);
    return [
      ...drafts.recoveries(key),
      ...drafts.deletedPrompts(key).map((row) => ({
        id: row.messageID,
        kind: "recoverable" as const,
        draft: row.content,
        run: () => void navigation.recoverDeletedPrompt(target, row),
        discard() {
          try {
            if (
              drafts.prompts?.discardDeleted(row) &&
              row.messageID === navigation.state.recoveringPrompt
            ) navigation.cancelDeletedRecovery();
          } catch (cause) {
            navigation.fail(cause);
          }
        },
      })),
    ];
  };
  return {
    environment,
    storage,
    index,
    resources,
    sidecars,
    disclosures,
    session,
    catalogConnection,
    drafts,
    reload,
    current,
    branchHistory,
    actions,
    rename,
    projectRename,
    revert,
    guard,
    navigation,
    desktop,
    transcriptScopes,
    deletedRecoveries,
    dispose: scope.dispose,
  };
}
