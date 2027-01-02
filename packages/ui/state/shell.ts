// SPDX-License-Identifier: LGPL-3.0-only
import { createMemo, createSignal, onCleanup } from "solid-js";
import { downloadCheckpoint } from "../download.ts";
import { newTabLinkHandler } from "../features/link-target.ts";
import {
  createShellPresence,
  livePresence,
  type PresenceSnapshot,
} from "./presence.ts";
export { createShellPresence, livePresence, type PresenceSnapshot };
import { entityKey } from "@otk/protocol";
import {
  activeTurnKey,
  type BranchHistory,
  browserEnvironment,
  type ClientSession,
  type ConfirmActionOptions,
  createClientRuntime,
  createDisclosures,
  createListScopes,
  createLiveClock,
  type createServerResources,
  type createSessionActions,
  createSessionActivityCut,
  createTextSize,
  type CurrentClient,
  type DesktopBridge,
  desktopPort,
  type Disclosures,
  type DraftRecovery,
  type Drafts,
  type DurableStore,
  type InputGuard,
  type ListInteraction,
  operationFailure,
  permissionTool,
  preferenceFailure,
  type ProjectSelection,
  projectTurnActivity,
  type Selection,
  type ServerResources,
  SESSION_TREE_DISCLOSURES,
  type SessionActions,
  type SessionActivityCut,
  sessionKey,
  type SessionRename,
  type SessionRevert,
  type ShellNavigation,
  toolWaitingForPermission,
  type TranscriptOwner,
  WorkPanel,
} from "@otk/client";
import { isAssistantTerminal } from "@otk/protocol";
import {
  disclosureLayoutField,
  projectLayoutKey,
  type SessionTreeKind,
  treeLayoutKey,
} from "@otk/protocol";
import type { Toggles } from "../components/Toggles.ts";
import { createPreferenceChoices, LOCAL_SIDECAR } from "@otk/client";
import { createAfterPaint } from "../components/viewport.ts";
import { createWorkModel } from "../components/work-log.ts";
import type { PartRegistry, ToolRegistry } from "../registries/renderers.ts";
import type { WorkRead, WorkSessionActions } from "../features/work-ports.ts";
import { solidState } from "./binding.ts";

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
  activityCut(target?: Selection): SessionActivityCut;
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
  /** Present only inside the desktop app. */
  desktop?: DesktopBridge;
  interact(): void;
}
/** Builds the client runtime on the browser page and binds it: text size,
 * Work, presence and renderer registries stay here; every framework-free
 * owner and decision reaction comes from `createClientRuntime`. */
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
  const paint = createAfterPaint();
  onCleanup(paint.stop);
  const panel = new WorkPanel(solidState);
  // One presence owner: navigation reads it to gate finish acknowledgement,
  // and the runtime's view observation subscribes to it, so regaining
  // presence re-observes the visible session and acknowledges a finish
  // learned while away.
  const presence = createShellPresence();
  const runtime = createClientRuntime(browserEnvironment(), {
    factory: solidState,
    api: o.api,
    build: o.build,
    policy: o.policy,
    reportOperation: o.reportOperation,
    confirm: o.confirm,
    forkReplyTime: o.forkReplyTime,
    openExecutionSettings: o.openExecutionSettings,
    promptCommitted: o.promptCommitted,
    sendNotice: o.sendNotice,
    disclosures: ({ resources, storage }) => {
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
      return createDisclosures({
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
    },
    retireTranscriptScope: (scope) => panel.retire(scope),
    presence: presence.read,
    observePresence: presence.subscribe,
    afterRender: paint.afterPaint,
    reloadPage: () => globalThis.location.reload(),
    exportCheckpoint: downloadCheckpoint,
    desktop: desktopPort(),
  });
  onCleanup(runtime.dispose);
  const {
    storage,
    resources,
    disclosures,
    session,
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
  } = runtime;
  const { sidecars, entry } = resources;
  const textSize = createTextSize({
    storage,
    legacySeed: o.legacyTextSize,
  });
  onCleanup(textSize.watch(window));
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
    failed: (key, cause) => o.reportOperation(preferenceFailure(key, cause)),
  });
  const layout = resources.shellLayout;
  resources.observe({ removed: (id) => listScopes.remove(id) });
  const [workNow, setWorkNow] = createSignal<number>();
  const workClock = createLiveClock(setWorkNow);
  const liveClock = {
    now: () => workNow() ?? Date.now(),
    retain: workClock.retain,
  };
  onCleanup(workClock.stop);
  const activityCut = (target?: Selection) =>
    createSessionActivityCut(
      target ? resources.entities(target.sidecarId) : undefined,
      target?.sessionID,
    );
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
      // Cached models outlive the computation that first selects them.
      const liveReplyKey = () =>
        activeTurnKey(
          activityCut(target),
          transcript.state.replyIDs,
          transcript.state.repliesByID,
          transcript.state.queuedIDs,
        );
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
        turnLive: (key) => key === liveReplyKey(),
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
      turnActivity: reply && records
        ? projectTurnActivity(activityCut(target), {
          isActiveTurn: reply.key === activeTurnKey(
            activityCut(target),
            records.state.replyIDs,
            records.state.repliesByID,
            records.state.queuedIDs,
          ),
          isTailSlice: reply.isTailRun !== false,
          messageTerminal: isAssistantTerminal(reply.message),
          hasActiveRecord: false,
        })
        : undefined,
      title,
      visible: rightView === "work" && !rightCollapsed,
      runs: shown.turn ? model?.runs(shown.turn) : undefined,
      mountKey: mount(),
    };
  });
  const work: ShellWork = {
    read,
    runs: (target, turn) => workModel(target)?.runs(turn),
    sliceRuns: (target, turn, segments, isTailSlice) =>
      workModel(target)?.sliceRuns(turn, segments, isTailSlice),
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
  document.addEventListener("visibilitychange", presence.observe);
  globalThis.addEventListener("focus", presence.observe);
  globalThis.addEventListener("blur", presence.observe);
  onCleanup(() => {
    document.removeEventListener("visibilitychange", presence.observe);
    globalThis.removeEventListener("focus", presence.observe);
    globalThis.removeEventListener("blur", presence.observe);
  });
  if (desktop) {
    const openNewTab = newTabLinkHandler(desktop.open);
    globalThis.addEventListener("click", openNewTab);
    onCleanup(() => globalThis.removeEventListener("click", openNewTab));
  }
  return {
    reload,
    textSize,
    interact() {
      const selected = session.state.selection;
      const run = selected &&
        resources.entities(selected.sidecarId).get(
          entityKey("session", selected.sessionID),
        );
      presence.reconcile((run?.counts.unseen ?? 0) > 0);
      transcriptScopes.interact();
    },
    listInteraction: listScopes.get,
    disclosures,
    work,
    activityCut,
    liveClock,
    toggles,
    resources,
    session,
    drafts,
    deletedRecoveries: runtime.deletedRecoveries,
    branchHistory,
    current,
    actions,
    rename,
    projectRename,
    revert,
    guard,
    navigation,
    desktop,
  };
}
