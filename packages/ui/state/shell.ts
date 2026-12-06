// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { downloadCheckpoint } from "../download.ts";
import { entityKey, errorMessage, randomID } from "@otk/protocol";
import {
  type BranchHistory,
  browserStorage,
  browserStorageNotice,
  type ClientSession,
  type ConfirmActionOptions,
  connectBranchHistory,
  connectStorageReconciliation,
  createCurrentClient,
  createDisclosures,
  createDrafts,
  createInputGuard,
  createListScopes,
  createLiveClock,
  createProjectRename,
  createPromptReloadReconciliation,
  createReload,
  createReloadSends,
  createServerResources,
  createSessionActions,
  createSessionRename,
  createSessionRevert,
  createShellNavigation,
  createTextSize,
  createTranscriptScopes,
  type CurrentClient,
  type Disclosures,
  type DraftRecovery,
  type Drafts,
  type DurableStore,
  type InputGuard,
  keyedReload,
  type ListInteraction,
  onBrowserStorageUnavailable,
  operationFailure,
  operationNotice,
  permissionActivityDisclosureScope,
  permissionTool,
  type ProjectSelection,
  RequestFailure,
  route,
  type Selection,
  serverReachable,
  type ServerResources,
  SESSION_TREE_DISCLOSURES,
  type SessionActions,
  sessionKey,
  type SessionRename,
  type SessionRevert,
  type ShellNavigation,
  toolWaitingForPermission,
  type TranscriptOwner,
  tryStorageOperation,
  WorkPanel,
} from "@otk/client";
import {
  disclosureLayoutField,
  projectLayoutKey,
  type SessionTreeKind,
  treeLayoutKey,
} from "@otk/protocol";
import type { Toggles } from "../components/Toggles.ts";
import { createPreferenceChoices, LOCAL_SIDECAR } from "@otk/client";
import { createWorkModel } from "../components/work-log.ts";
import type { PartRegistry, ToolRegistry } from "../registries/renderers.ts";
import type { WorkRead, WorkSessionActions } from "../features/work-ports.ts";
import { solidState } from "./binding.ts";
import { createIndex } from "./index.ts";
import { createSession } from "./session.ts";
import { createSidecars } from "./sidecars.ts";

export interface ShellWork extends WorkSessionActions {
  read(): WorkRead | undefined;
  show(target: Selection & { turn: string; run?: string }): boolean;
  step(delta: -1 | 1): boolean;
}

export interface ShellState {
  textSize: ReturnType<typeof createTextSize>;
  reload: import("@otk/client").Reload;
  listInteraction(project: ProjectSelection, task?: string): ListInteraction;
  disclosures: Disclosures;
  work: ShellWork;
  liveClock: import("../components/live-clock.ts").LiveClock;
  toggles: Toggles;
  resources: ServerResources;
  session: ClientSession;
  drafts: Drafts;
  deletedRecoveries(target: Selection): readonly DraftRecovery[];
  branchHistory: BranchHistory;
  current: CurrentClient;
  actions: SessionActions;
  rename: SessionRename;
  projectRename: import("@otk/client").ProjectRename;
  revert: SessionRevert;
  guard: InputGuard;
  navigation: ShellNavigation;
  interact(): void;
}
/** Browser capabilities and split reactive effects bind the framework-free owners. */
export function createShellState(
  o: {
    api: URL;
    parts: PartRegistry;
    tools: ToolRegistry;
    build?: string;
    legacyTextSize?: unknown;
    policy?: import("@otk/protocol").ClientRequestPolicy;
    confirm(message: string, options?: ConfirmActionOptions): Promise<boolean>;
    forkReplyTime(at: number): string;
    reportOperation: import("@otk/client").OperationReportPort;
    openExecutionSettings?: Parameters<
      typeof createServerResources
    >[0]["openExecutionSettings"];
    promptCommitted?(message: import("@otk/protocol").UserMessage): void;
    sendNotice?: Parameters<typeof createSessionActions>[0]["sendNotice"];
  },
): ShellState {
  const index = createIndex();
  const storage = browserStorage();
  onCleanup(
    onBrowserStorageUnavailable((area) =>
      o.reportOperation(operationNotice("info", browserStorageNotice(area)))
    ),
  );
  const textSize = createTextSize({
    storage,
    legacySeed: o.legacyTextSize,
  });
  onCleanup(textSize.watch(window));
  const resources = createServerResources({
    index,
    factory: solidState,
    error: (error) => navigation.fail(error),
    reportOperation: o.reportOperation,
    approvalStorage: storage,
    layoutStorage: {
      key: `otk.pending-layout.v1:${o.api.href}`,
      area: browserStorage("sessionStorage"),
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
        connection: {
          api: o.api,
          page: { build: o.build },
          policy: o.policy,
          requests: { reconcileStorage: true },
          reload: () => reload.run(),
          retireRequestDisclosures: (scope) => disclosures.retire({ scope }),
        },
        sessionTitle: (sidecarId, sessionID) =>
          index.get(sidecarId, sessionID)?.title,
      }),
  });
  const { sidecars, entry } = resources;
  const listScopes = createListScopes(solidState);
  const toggles = createPreferenceChoices({
    factory: solidState,
    persist: resources.setPreference,
    storage,
    scope: (principal) =>
      JSON.stringify([
        `otk.pending-preferences.v1:${o.api.href}`,
        sidecars.connection(LOCAL_SIDECAR).requests.clientID,
        principal,
      ]),
    intent: () => sidecars.connection(LOCAL_SIDECAR).rpc.intent(),
    failed: (key, cause) =>
      o.reportOperation(operationFailure(cause, {
        facts: {
          action: "prefs.set",
          actionLabel: "Saving preferences",
          ...(key && { target: { label: key } }),
        },
      })),
  });
  const layout = resources.shellLayout;
  const expanded = (collapsed: boolean | undefined) =>
    collapsed === undefined ? undefined : !collapsed;
  const treeStore = (kind: SessionTreeKind): DurableStore => ({
    read: ({ scope: sidecarId, id }) =>
      expanded(
        layout().treeCollapsed?.[treeLayoutKey({ sidecarId, kind, id })],
      ),
    save: ({ scope: sidecarId, id }, open) =>
      resources.treeCollapse({ sidecarId, kind, id }, !open),
    status: ({ scope: sidecarId, id }) =>
      resources.disclosureStatus(
        disclosureLayoutField({ sidecarId, kind, id }),
      ),
  });
  const programKey = ({ scope, id }: { scope: string; id: string }) =>
    `otk.disclosure.program:${JSON.stringify([scope, id])}`;
  const disclosures = createDisclosures({
    factory: solidState,
    onSaveFailure: (kind, { scope, id }, cause, retry) => {
      const retire = o.reportOperation(operationFailure(cause, {
        facts: {
          actionLabel: "Saving tree layout",
          target: kind === "projectBranch"
            ? { sidecarId: scope, directory: id }
            : kind === SESSION_TREE_DISCLOSURES.session
            ? { sidecarId: scope, sessionID: id }
            : kind === SESSION_TREE_DISCLOSURES.task
            ? { sidecarId: scope }
            : undefined,
        },
        taskID: kind === SESSION_TREE_DISCLOSURES.task ? id : undefined,
        recover: {
          label: "Retry",
          run: () => {
            retire?.();
            return retry();
          },
        },
      }));
    },
    durable: {
      [SESSION_TREE_DISCLOSURES.session]: treeStore("session"),
      [SESSION_TREE_DISCLOSURES.task]: treeStore("task"),
      [SESSION_TREE_DISCLOSURES.ungrouped]: treeStore("ungrouped"),
      projectBranch: {
        read: ({ scope: sidecarId, id: directory }) =>
          expanded(
            layout().projectCollapsed
              ?.[projectLayoutKey({ sidecarId, directory })],
          ),
        save: ({ scope: sidecarId, id: directory }, open) =>
          resources.projectCollapse({ sidecarId, directory }, !open),
        status: ({ scope: sidecarId, id: directory }) =>
          resources.disclosureStatus(
            disclosureLayoutField({ sidecarId, directory }),
          ),
      },
      program: {
        read: (identity) => {
          const value = storage?.getItem(programKey(identity));
          return value == null ? undefined : value === "open";
        },
        save: (identity, open) => {
          storage?.setItem(programKey(identity), open ? "open" : "closed");
          return Promise.resolve();
        },
      },
      discovered: {
        read: () => expanded(layout().discoveredCollapsed),
        save: (_, open) => resources.discoveredCollapse(!open),
        status: () => resources.disclosureStatus("discoveredCollapsed"),
      },
    },
  });
  resources.observe({ removed: (id) => listScopes.remove(id) });
  const panel = new WorkPanel(solidState);
  const session = createSession(
    (id) => sidecars.connection(id),
    entry,
    (target) => ({
      key: resources.connectionKey(target.sidecarId),
      connected: resources.linked(target.sidecarId, target.sessionID),
      available: resources.declares(
        target.sidecarId,
        "models",
        target.sessionID,
      ),
    }),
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
    (scope) => panel.retire(scope),
    o.reportOperation,
  );
  const [workNow, setWorkNow] = createSignal<number>();
  const workClock = createLiveClock(setWorkNow);
  const liveClock = {
    now: () => workNow() ?? Date.now(),
    retain: workClock.retain,
  };
  onCleanup(workClock.stop);
  const workModels = new WeakMap<
    TranscriptOwner,
    ReturnType<typeof createWorkModel>
  >();
  const workModel = (target: Selection) => {
    // Recheck the collection when the selected session binds its body.
    void session.state.content;
    const transcript = session.transcripts.get(target);
    if (!transcript) return;
    let model = workModels.get(transcript);
    if (!model) {
      const prefs = () => toggles.state.prefs;
      const context = () => ({
        directory: entry(target.sidecarId, target.sessionID)?.directory,
        paths: session.directoryCatalog?.state.catalog?.paths,
      });
      const permissions = () =>
        sidecars.connection(target.sidecarId).attention.permissions(
          target.sessionID,
          (id) => entry(target.sidecarId, id),
          true,
        );
      let revision = {
        prefs: prefs(),
        ...context(),
        permissions: permissions(),
      };
      const samePermissions = (a: typeof revision.permissions, b: typeof a) =>
        a.length === b.length && a.every((item, i) => item === b[i]);
      model = createWorkModel({
        reply: (key) => transcript.state.repliesByID[key],
        replyKeys: () => transcript.state.replyIDs,
        replyRevision: () => transcript.state.revision,
        presentation: (part) => o.parts.presentation(part, prefs(), context()),
        panelPresentation: (part) => o.parts.presentation(part, prefs()),
        prepareTool: (part) => {
          if (part.kind !== "tool") return;
          const requests = revision.permissions;
          const call = permissionTool(part.call, requests);
          return {
            call,
            preview: o.tools.presentation(call, {
              directory: revision.directory,
            }),
            waiting: toolWaitingForPermission(call, requests),
          };
        },
        presentationRevision: () => {
          const next = {
            prefs: prefs(),
            ...context(),
            permissions: permissions(),
          };
          if (
            next.prefs !== revision.prefs ||
            next.directory !== revision.directory ||
            next.paths !== revision.paths ||
            !samePermissions(next.permissions, revision.permissions)
          ) revision = next;
          return revision;
        },
        clock: liveClock,
      });
      workModels.set(transcript, model);
    }
    return model;
  };
  const selection = createMemo(() => {
    const target = session.state.selection;
    if (!target) return;
    const model = workModel(target);
    const turns = model?.turns() ?? [];
    const scope = sessionKey(target.sidecarId, target.sessionID);
    const tail = turns.at(-1);
    const shown = panel.shown(
      scope,
      turns,
      tail ? model?.runs(tail)?.live?.key : undefined,
    );
    return { target, scope, turns, shown, model };
  });
  // Cooling does not retire selection; only a scope or turn change remounts.
  const mount = createMemo((previous?: { scope: string; turn: string }) => {
    const current = selection();
    if (!current?.shown.turn) return;
    const { scope, shown: { turn } } = current;
    return previous?.scope === scope && previous.turn === turn
      ? previous
      : { scope, turn };
  });
  const read = createMemo((): WorkRead | undefined => {
    const selected = selection();
    if (!selected) return;
    const { target, scope, turns, shown, model } = selected;
    const { rightView, rightCollapsed } = layout();
    const records = session.transcripts.get(target);
    const reply = shown.turn
      ? records?.state.repliesByID[shown.turn]
      : undefined;
    const message = reply?.message;
    const prompt = message?.role === "assistant" && message.replyTo
      ? records?.state.messagesByID[message.replyTo]
      : undefined;
    let title = "Reply";
    if (rightView === "work" && !rightCollapsed) {
      for (const part of prompt?.parts ?? []) {
        const text = o.parts.presentation(part, toggles.state.prefs).text
          ?.trim();
        if (text) {
          title = text.split(/\r?\n/, 1)[0];
          break;
        }
      }
    }
    return {
      target,
      scope,
      turns,
      shown,
      reply,
      title,
      visible: rightView === "work" && !rightCollapsed,
      runs: shown.turn ? model?.runs(shown.turn) : undefined,
      mountKey: mount(),
    };
  });
  const work: ShellWork = {
    read,
    runs: (target, turn) => workModel(target)?.runs(turn),
    show(target) {
      const current = selection();
      if (
        !current ||
        current.scope !== sessionKey(target.sidecarId, target.sessionID) ||
        !current.turns.includes(target.turn)
      ) return false;
      panel.show(current.scope, target, current.turns);
      return true;
    },
    step(delta) {
      const current = selection();
      return !!current &&
        panel.step(current.scope, delta, current.turns, current.shown);
    },
    shows(target, turn) {
      const current = read();
      return !!current?.visible &&
        current.scope === sessionKey(target.sidecarId, target.sessionID) &&
        current.shown.turn === turn;
    },
  };
  const hasServer = (id: string) =>
    sidecars.state.list.some((server) => server.id === id);
  const tabStorage = browserStorage("sessionStorage");
  let attachmentScope = randomID();
  tryStorageOperation(() => {
    if (!tabStorage) return;
    const key = `otk.reload-files.v1:${o.api.href}`;
    const stored = tabStorage.getItem(key);
    if (stored) attachmentScope = stored;
    else tabStorage.setItem(key, attachmentScope);
  }, "sessionStorage");
  const drafts = createDrafts(solidState, {
    scope: attachmentScope,
    savePrompts(records) {
      reload.writeInput("prompts", records);
    },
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
  const reload = createReload({
    factory: solidState,
    key: `otk.reload.v1:${o.api.href}`,
    storage: tabStorage,
    files: drafts.reloadFiles,
    navigate: () => globalThis.location.reload(),
    reachable: () => serverReachable(o.api),
    owners: {
      drafts,
      ...(drafts.promptReload ? { prompts: drafts.promptReload } : {}),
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
  onCleanup(reload.observeInput("prompts", drafts.subscribe));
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
          run: () => saved.exportTo(downloadCheckpoint),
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
  onCleanup(() => retireQuarantine?.());
  let retireInputFailure: void | (() => void);
  function publishInputSaveFailure() {
    retireInputFailure?.();
    const failure = reload.failure();
    retireInputFailure = failure && o.reportOperation(operationFailure(
      new Error(failure.reason),
      { recover: { label: "Retry", run: failure.retry } },
    ));
  }
  onCleanup(reload.subscribe(publishInputSaveFailure));
  onCleanup(() => retireInputFailure?.());
  const beforeUnload = (event: BeforeUnloadEvent) => {
    try {
      reload.checkpoint();
    } catch (cause) {
      console.error("Reload checkpoint diagnostic", cause);
      event.preventDefault();
      event.returnValue = "";
    }
  };
  globalThis.addEventListener("beforeunload", beforeUnload);
  onCleanup(() => globalThis.removeEventListener("beforeunload", beforeUnload));
  const current = createCurrentClient(
    () => session.state.selection,
    (id) => sidecars.connection(id),
  );
  const branchHistory = connectBranchHistory({
    reportOperation: o.reportOperation,
    storage,
    drafts,
    factory: solidState,
    api: o.api,
    resources,
    transcripts: session.transcripts,
    attachments: (parts, origin) => actions.attachments(parts, origin),
  });
  const actions = createSessionActions({
    promptCommitted: o.promptCommitted,
    reportOperation: o.reportOperation,
    sendNotice: o.sendNotice,
    resources,
    session,
    current,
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
    factory: solidState,
  });
  const restoreSend = (
    target: import("@otk/client").Selection,
    saved: Parameters<ReturnType<typeof actions.delivery>["resume"]>[0],
    intent?: import("@otk/client").ClientIntent,
  ) => {
    const delivery = actions.delivery(target);
    const key = sessionKey(target.sidecarId, target.sessionID);
    const id = "message" in saved ? saved.message.id : saved.messageID;
    const outcome = drafts.resumeSend(
      key,
      id,
      () => void delivery.checkSend(id),
    );
    const operation = intent && sidecars.connection(target.sidecarId).requests
      .operations(target.sessionID)
      .find(({ state }) =>
        state.ref.clientID === intent.clientID && state.ref.key === intent.key
      );
    delivery.resume(
      saved,
      operation?.result as
        | Promise<import("@otk/protocol").SubmissionReceipt | null>
        | undefined,
      outcome && {
        outcome,
        recovery: () => drafts.recoveries(key).find((draft) => draft.id === id),
      },
    );
  };
  const rename = createSessionRename({
    rename: actions.rename,
    pendingWrites: actions.pendingWrites,
    reportOperation: o.reportOperation,
    title: (target) =>
      resources.entry(target.sidecarId, target.sessionID)?.title,
    deleted: (target) =>
      !!resources.entry(target.sidecarId, target.sessionID)?.deleted,
    factory: solidState,
  });
  reload.register("rename", rename);
  const projectRename = createProjectRename({
    update: (target, name) => resources.updateProject(target, { name }),
    reportOperation: o.reportOperation,
    factory: solidState,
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
    factory: solidState,
  });
  createEffect(() => {
    const target = rename.state.editing;
    const entry = target && resources.entry(target.sidecarId, target.sessionID);
    return [entry?.title, entry?.deleted];
  }, () => rename.observe());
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
  // One presence owner: navigation reads it to gate finish acknowledgement,
  // and the view effect below tracks it, so regaining presence re-observes
  // the visible session and acknowledges a finish learned while away.
  const [visible, setVisible] = createSignal(
    document.visibilityState === "visible",
  );
  const [focused, setFocused] = createSignal(document.hasFocus());
  const observePresence = () => {
    setVisible(document.visibilityState === "visible");
    setFocused(document.hasFocus());
  };
  document.addEventListener("visibilitychange", observePresence);
  globalThis.addEventListener("focus", observePresence);
  globalThis.addEventListener("blur", observePresence);
  const navigation = createShellNavigation({
    resources,
    actions,
    guard,
    drafts,
    session,
    factory: solidState,
    presence: () => ({ focused: focused(), visible: visible() }),
    confirm: o.confirm,
    forkReplyTime: o.forkReplyTime,
    reportOperation: o.reportOperation,
  });
  reload.register("helper-composer", navigation.composerReload);
  const reconciliation = connectStorageReconciliation(sidecars);
  const reloadSends = createReloadSends({
    drafts,
    snapshot: actions.snapshotSends,
    restore: restoreLifecycleSend,
    source: (target) =>
      resources.entry(target.sidecarId, target.sessionID)?.title ??
        (hasServer(target.sidecarId)
          ? "a deleted session"
          : "a removed server"),
  });
  onCleanup(reload.register("send-lifecycle", reloadSends));
  onCleanup(reload.register("transcripts", reloadSends.transcripts));
  onCleanup(reconciliation.register("send-lifecycle", reloadSends));
  function restoreLifecycleSend(
    target: Selection,
    saved: Parameters<SessionActions["restoreSend"]>[1],
  ) {
    if (saved.forwarded && saved.entry) {
      restoreSend(target, saved.entry, saved.intent);
      return;
    }
    const key = sessionKey(target.sidecarId, target.sessionID);
    const id = saved.messageID;
    const outcome = id && drafts.resumeSend(key, id, checkSavedSend);
    function checkSavedSend() {
      if (id) void actions.delivery(target).checkSend(id);
    }
    function savedRecovery() {
      return drafts.recoveries(key).find((draft) => draft.id === id);
    }
    actions.restoreSend(
      target,
      saved,
      outcome ? { outcome, recovery: savedRecovery } : undefined,
    );
  }
  function onStorageFrame(
    id: string,
    frame: import("@otk/protocol").ServerFrame,
  ) {
    if (frame.t !== "welcome") return;
    void reconcileStorage(id).catch(navigation.fail);
  }
  async function reconcileStorage(id: string) {
    await reload.ready;
    await reconciliation.welcome(id);
  }
  onCleanup(resources.observe({ frame: onStorageFrame }));
  void reload.ready.then(reloadSends.readCaptures);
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
  onCleanup(reconciliation.register("prompts", reloadPrompts));
  void reload.ready.then(reloadPrompts.read);
  void reload.ready.then(reconcileRemovedServers).catch(navigation.fail);
  function restorePromptFromStorage(
    ...args: Parameters<SessionActions["restorePrompt"]>
  ) {
    void actions.restorePrompt(...args).catch(navigation.fail);
  }
  const transcriptScopes = createTranscriptScopes({ resources, session });
  createEffect(() => {
    const { back, forward } = navigation.state.history;
    return [back, forward].flatMap((entry) => {
      const selection = entry && entry !== "unrecorded" && route(entry.hash);
      return selection ? [selection] : [];
    });
  }, resources.historyNeighbors);
  createEffect(
    () => session.state.selection,
    (target) => branchHistory.select(target),
  );
  onCleanup(() => {
    document.removeEventListener("visibilitychange", observePresence);
    globalThis.removeEventListener("focus", observePresence);
    globalThis.removeEventListener("blur", observePresence);
    transcriptScopes.stop();
    actions.dispose();
  });
  createEffect(() => ({
    project: navigation.state.project,
    selected: session.state.selection,
    pendingSelection: navigation.state.pendingSelection,
    // Tab visibility gates seen acknowledgements, not ownership of the
    // committed reading window. Settings deliberately replace that surface.
    screen: !navigation.state.settings,
  }), (value) => transcriptScopes.update(value));
  createEffect(() => {
    focused();
    visible();
    void navigation.state.revisit;
    void navigation.state.destinationLoad;
    // Reading an earlier branch is not viewing the live session's terminal.
    // Resume this ordinary view intent with current facts when returning live.
    if (!branchHistory.viewingLive()) return;
    const selected = session.state.selection, data = actions.info();
    const project = selected ? undefined : navigation.state.project;
    const sidecar = selected?.sidecarId ?? project?.sidecarId;
    const run = selected &&
      resources.entities(selected.sidecarId).get(
        entityKey("session", selected.sessionID),
      );
    return {
      selected,
      directory: selected ? data?.directory : project?.directory,
      loading: session.state.loading,
      settings: navigation.state.settings,
      connected: !!sidecar && resources.connected(sidecar),
      finish: run?.terminal ?? 0,
      runID: run?.runID,
    };
  }, (value) => {
    if (value) navigation.observeView(value);
  });
  createEffect(() => {
    const p = navigation.state.project;
    return p &&
      { p, input: resources.tabSnapshot(p), selected: session.state.selection };
  }, (value) => {
    if (value) resources.syncTabs(value.p, value.input, value.selected);
  });
  const deletedRecoveries: ShellState["deletedRecoveries"] = (target) => {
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
    reload,
    textSize,
    interact: transcriptScopes.interact,
    listInteraction: listScopes.get,
    disclosures,
    work,
    liveClock,
    toggles,
    resources,
    session,
    drafts,
    deletedRecoveries,
    branchHistory,
    current,
    actions,
    rename,
    projectRename,
    revert,
    guard,
    navigation,
  };
}
