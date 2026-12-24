// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ClientSession,
  type ClientTabs,
  type Draft,
  draftApprovalPolicy,
  type DraftCatalogBorrower,
  type DraftOfferCapabilities,
  draftOfferIssues,
  loadHistory,
  type PendingTaskMember,
  placeDraftInstances,
  type ProjectSelection,
  type Selection,
  type ServerResources,
  type SessionActions,
  type SlottedModelCatalog,
} from "@otk/client";
import type {
  CapabilityName,
  HarnessInstance,
  Preferences,
} from "@otk/protocol";
import { createEffect, createMemo, onCleanup } from "solid-js";
import type { SessionPorts } from "../registries/session.tsx";
import { sessionPorts } from "./session-ports.ts";

function slotOf(instance: HarnessInstance): string {
  return instance.adapterKind ?? instance.kind;
}

/** Resolve all candidate instances for a draft's live execution place. */
export function resolveDraftPlaceInstances(
  resources: ServerResources,
  waiting: PendingTaskMember,
): {
  readonly connected: readonly HarnessInstance[];
  readonly stoppedSlots: readonly { slot: string; label: string }[];
} {
  const { sidecarId } = waiting.target;
  const server = resources.server(sidecarId);
  const roster = server?.roster?.instances ?? [];
  const execution = resources.projectExecutionTarget(waiting.target);
  const profile = resources.programs(sidecarId).profile(
    execution?.targetProfile,
  );
  if (execution?.desired.mode === "container") {
    if (profile?.status === "running") {
      return {
        connected: placeDraftInstances(profile.instance, roster),
        stoppedSlots: [],
      };
    }
    const known = profile?.instance
      ? roster.filter((item) =>
        (item.place ?? item.profileID ?? item.id) === profile.instance
      )
      : [];
    if (known.length) {
      return {
        connected: [],
        stoppedSlots: known.map((item) => ({
          slot: slotOf(item),
          label: item.displayName ?? item.label,
        })),
      };
    }
    const enabled = (resources.adapterSettings(sidecarId) ?? [])
      .filter((item) => item.applied)
      .map((item) => ({ slot: item.kind, label: item.label }));
    return { connected: [], stoppedSlots: enabled };
  }
  const hostInstances = roster.filter((item) =>
    item.status === "connected" && !item.container && !item.profileID &&
    !item.place
  );
  return { connected: hostInstances, stoppedSlots: [] };
}

/** Unified reactive SessionPorts surviving draft -> materialized session without remounting. */
export function createConversationPorts(o: {
  scopeKey: string;
  liveTarget(): Selection | undefined;
  liveWaiting(): PendingTaskMember | undefined;
  draft(): Draft;
  resources: ServerResources;
  actions: SessionActions;
  session: ClientSession;
  guard: { mark(owner: string, dirty: boolean, input?: string): void };
  prefs(): Preferences;
  choosePermissionAuto(
    target: Selection,
    choice: boolean | null,
  ): Promise<void>;
  setDraftPermissionAuto(id: string, choice: boolean | null): void;
  liveClock?: SessionPorts["liveClock"];
  tabs?(): ClientTabs | undefined;
  mountDraftImageComposer?: SessionPorts["mountDraftImageComposer"];
  onDraftSend(
    waiting: PendingTaskMember,
    input: import("@otk/protocol").ComposerInput,
    origin?: import("@otk/protocol").RequestOrigin,
    capture?: import("@otk/client").DraftSendCapture,
  ): Promise<import("@otk/client").SendOutcome>;
}) {
  const livePorts = createMemo(() => {
    const target = o.liveTarget();
    if (!target) return undefined;
    return sessionPorts({
      target,
      resources: o.resources,
      actions: o.actions,
      session: o.session,
      guard: o.guard,
      liveClock: o.liveClock,
      mountDraftImageComposer: o.mountDraftImageComposer,
      prefs: o.prefs,
      choosePermissionAuto: o.choosePermissionAuto,
      tabs: o.tabs,
    });
  });

  const placeInfo = createMemo(() => {
    if (o.liveTarget()) return undefined;
    const waiting = o.liveWaiting();
    if (!waiting) return undefined;
    return resolveDraftPlaceInstances(o.resources, waiting);
  });

  let borrower: DraftCatalogBorrower | undefined;
  let borrowerKey = "";
  const activeSlot = createMemo((): string | undefined => {
    if (o.liveTarget()) return undefined;
    const info = placeInfo();
    if (!info) return undefined;
    const explicit = o.draft().slot ?? o.liveWaiting()?.slot;
    if (explicit) {
      if (
        info.connected.some((inst) => slotOf(inst) === explicit) ||
        info.stoppedSlots.some((entry) => entry.slot === explicit)
      ) return explicit;
    }
    return info.connected[0]
      ? slotOf(info.connected[0])
      : info.stoppedSlots[0]?.slot;
  });

  const activeInstance = createMemo((): HarnessInstance | undefined => {
    const info = placeInfo();
    const slot = activeSlot();
    if (!info || !slot) return undefined;
    return info.connected.find((inst) => slotOf(inst) === slot);
  });

  const preview = o.resources.permissionPreview(() => {
    const waiting = o.liveWaiting();
    if (!waiting || o.liveTarget()) return;
    const { sidecarId, directory } = waiting.target;
    const execution = o.resources.projectExecutionTarget(waiting.target);
    return {
      sidecarId,
      directory,
      instance: activeInstance()?.id,
      slot: activeSlot(),
      place: execution?.targetProfile ?? execution?.desired.mode,
    };
  });
  createEffect(preview.connection, preview.resource.connect);
  onCleanup(preview.resource.dispose);

  const draftFrecencyTarget = createMemo((previous?: ProjectSelection) => {
    if (livePorts()?.frecencyCatalog) return;
    const target = o.liveWaiting()?.target;
    if (!target) return o.liveTarget() ? previous : undefined;
    const { sidecarId, directory } = target;
    return previous?.sidecarId === sidecarId && previous.directory === directory
      ? previous
      : { sidecarId, directory };
  });
  const draftFrecency = createMemo(() => {
    const target = draftFrecencyTarget();
    if (!target) return;
    const lease = o.resources.frecencyCatalog(
      target.sidecarId,
      target.directory,
    );
    onCleanup(lease.release);
    return lease;
  });

  const ensureBorrower = () => {
    if (o.liveTarget()) {
      borrower?.dispose();
      borrower = undefined;
      borrowerKey = "";
      return undefined;
    }
    const waiting = o.liveWaiting();
    const info = placeInfo();
    if (!waiting || !info) return undefined;
    const ids = info.connected
      .filter((inst) => inst.capabilities.includes("catalogs"))
      .map((inst) => inst.id);
    const nextKey = JSON.stringify([
      waiting.target.sidecarId,
      waiting.target.directory,
      ids,
    ]);
    if (nextKey !== borrowerKey) {
      borrower?.dispose();
      borrower = ids.length
        ? o.resources.draftCatalogs?.(
          waiting.target.sidecarId,
          waiting.target.directory,
          ids,
          activeInstance()?.id,
        )
        : undefined;
      borrowerKey = nextKey;
    } else {
      borrower?.select(activeInstance()?.id);
    }
    return borrower;
  };

  createEffect(
    () => [o.liveTarget(), o.liveWaiting(), placeInfo(), activeInstance()],
    () => {
      ensureBorrower();
    },
  );
  onCleanup(() => {
    borrower?.dispose();
    borrower = undefined;
    borrowerKey = "";
  });

  const slottedModels = createMemo((): readonly SlottedModelCatalog[] => {
    if (o.liveTarget()) return [];
    const info = placeInfo();
    if (!info) return [];
    const currentBorrower = ensureBorrower();
    if (info.connected.length) {
      return info.connected.map((inst) => {
        const lease = currentBorrower?.leases.get(inst.id);
        return {
          slot: slotOf(inst),
          label: inst.displayName ?? inst.label,
          catalog: lease?.state.catalog?.values.models?.value,
          connected: true,
        };
      });
    }
    return info.stoppedSlots.map((entry) => ({
      slot: entry.slot,
      label: entry.label,
      connected: false,
    }));
  });

  const capabilities = (): DraftOfferCapabilities => {
    const inst = activeInstance();
    if (!inst) {
      // Stopped container or single-host default: allow standard capabilities
      // until container starts; server validates slot capabilities at Send.
      return { files: true, images: true, pdf: true, shell: true };
    }
    const caps = inst.capabilities;
    return {
      files: caps.includes("files"),
      images: caps.includes("images") || caps.includes("prompt"),
      pdf: caps.includes("files"),
      shell: caps.includes("shell"),
    };
  };

  const issues = (): string[] => {
    if (o.liveTarget() || !o.liveWaiting()) return [];
    return draftOfferIssues(o.draft(), capabilities());
  };

  const activeDirectoryCatalog = () => {
    const live = livePorts();
    if (live) return live.directoryCatalog;
    const inst = activeInstance();
    const currentBorrower = ensureBorrower();
    return inst ? currentBorrower?.leases.get(inst.id) : undefined;
  };

  const unavailable = (): Promise<never> =>
    Promise.reject(new Error("The session has not opened yet"));

  const ports: SessionPorts = {
    get liveClock() {
      return livePorts()?.liveClock ?? o.liveClock;
    },
    supports(capability: CapabilityName) {
      const live = livePorts();
      if (live) return live.supports(capability);
      if (capability === "history") {
        return o.resources.anyAdvertised(capability);
      }
      if (capability === "prompt") return true;
      if (capability === "models") return slottedModels().length > 0;
      const inst = activeInstance();
      if (!inst) {
        const w = o.liveWaiting();
        return w ? o.resources.declares(w.target.sidecarId, capability) : false;
      }
      return inst.capabilities.includes(capability);
    },
    rpc(method, params, options) {
      const live = livePorts();
      if (live) return live.rpc(method, params, options);
      return unavailable();
    },
    connectionKey() {
      const live = livePorts();
      if (live) return live.connectionKey?.();
      const w = o.liveWaiting();
      return w ? o.resources.connectionKey(w.target.sidecarId) : undefined;
    },
    connected() {
      const live = livePorts();
      if (live) return live.connected?.() ?? false;
      const w = o.liveWaiting();
      return w ? o.resources.connected(w.target.sidecarId) : false;
    },
    requestConnected() {
      const live = livePorts();
      if (live) return live.requestConnected?.() ?? false;
      const w = o.liveWaiting();
      return w ? o.resources.connected(w.target.sidecarId) : false;
    },
    get onToolCompleted() {
      return livePorts()?.onToolCompleted;
    },
    get modelCatalog() {
      return livePorts()?.modelCatalog;
    },
    get directoryCatalog() {
      return activeDirectoryCatalog();
    },
    activeDirectoryCatalog,
    slottedModels,
    activeSlot,
    get frecencyCatalog() {
      return livePorts()?.frecencyCatalog ?? draftFrecency();
    },
    get bumpFrecency() {
      return livePorts()?.bumpFrecency;
    },
    permissionPolicy() {
      const live = livePorts();
      if (live) return live.permissionPolicy?.();
      const waiting = o.liveWaiting();
      if (!waiting) return;
      return {
        ...draftApprovalPolicy(preview.resource.state, waiting.permissionAuto),
        scope: "this new session and its helpers",
        readOnly: waiting.phase !== "draft",
        onChoose(choice) {
          o.setDraftPermissionAuto(waiting.id, choice);
          return Promise.resolve();
        },
      };
    },
    get feedback() {
      return livePorts()?.feedback;
    },
    sessionID() {
      const live = livePorts();
      if (live) return live.sessionID();
      return o.liveWaiting()?.id ?? o.scopeKey;
    },
    mountDraftImageComposer: o.mountDraftImageComposer,
    composerTarget() {
      const live = livePorts();
      if (live) return live.composerTarget?.() ?? { session: live.sessionID() };
      const w = o.liveWaiting();
      if (!w) return { session: "New session" };
      const target = w.target;
      if (target.kind === "new-task") {
        return { task: w.name ?? w.label, session: "New session" };
      }
      if (target.kind === "task") {
        const taskID = target.taskID;
        const task = o.resources.inbox(target.sidecarId).state.inbox.tasks
          .find((t) => t.id === taskID);
        return { task: task?.name, session: "New session" };
      }
      return { session: "New session" };
    },
    failureTarget() {
      const live = livePorts();
      if (live) return live.failureTarget?.() ?? {};
      const w = o.liveWaiting();
      return w
        ? {
          sidecarId: w.target.sidecarId,
          directory: w.target.directory,
          label: "New session",
        }
        : {};
    },
    failureExecutionName() {
      return livePorts()?.failureExecutionName?.();
    },
    directory() {
      const live = livePorts();
      if (live) return live.directory();
      const w = o.liveWaiting();
      return Promise.resolve(w?.target.directory ?? "");
    },
    entry(id) {
      return livePorts()?.entry(id);
    },
    get entityFacts() {
      return livePorts()?.entityFacts;
    },
    retainSessionReference(id) {
      return livePorts()?.retainSessionReference?.(id) ?? (() => {});
    },
    get entities() {
      return livePorts()?.entities;
    },
    status(id) {
      return livePorts()?.status?.(id);
    },
    location(id) {
      return livePorts()?.location?.(id) ?? "";
    },
    shells() {
      return livePorts()?.shells?.();
    },
    get terminalBox() {
      return livePorts()?.terminalBox;
    },
    trail() {
      return livePorts()?.trail?.();
    },
    get liveWork() {
      return livePorts()?.liveWork;
    },
    get ledger() {
      return livePorts()?.ledger;
    },
    stopHelper(id) {
      return livePorts()?.stopHelper?.(id) ?? Promise.resolve();
    },
    clearFinished(task) {
      return livePorts()?.clearFinished?.(task) ?? Promise.resolve();
    },
    permissions() {
      return livePorts()?.permissions() ?? [];
    },
    permissionRecovery() {
      return livePorts()?.permissionRecovery?.();
    },
    permissionVisible(request) {
      return livePorts()?.permissionVisible?.(request) ?? false;
    },
    permissionDock() {
      return livePorts()?.permissionDock?.() ?? {};
    },
    questions() {
      return livePorts()?.questions() ?? [];
    },
    replyPermission(input) {
      return livePorts()?.replyPermission?.(input) ?? unavailable();
    },
    replyQuestion(input) {
      return livePorts()?.replyQuestion?.(input) ?? unavailable();
    },
    replyForm(input) {
      return livePorts()?.replyForm?.(input) ?? unavailable();
    },
    questionResponse(id) {
      return livePorts()?.questionResponse?.(id);
    },
    observeQuestionResponse(listener) {
      return livePorts()?.observeQuestionResponse?.(listener) ?? (() => {});
    },
    forms() {
      return livePorts()?.forms?.() ?? [];
    },
    get requests() {
      return livePorts()?.requests;
    },
    prefs: o.prefs,
    dirty(owner, value, input) {
      const live = livePorts();
      if (live) live.dirty(owner, value, input);
      else o.guard.mark(owner, value, input);
    },
    act(action) {
      const live = livePorts();
      return live ? live.act(action) : action();
    },
    send(input, origin, capture) {
      const live = livePorts();
      if (live) return live.send(input, origin, capture);
      const w = o.liveWaiting();
      if (!w) return unavailable();
      return o.onDraftSend(w, input, origin, capture);
    },
    history() {
      const live = livePorts();
      return live ? live.history() : loadHistory(o.resources.historySources());
    },
    attachments(parts) {
      const live = livePorts();
      if (live) return live.attachments(parts);
      return Promise.resolve(parts);
    },
    compact(model) {
      return livePorts()?.compact?.(model) ?? unavailable();
    },
  };

  return {
    ports,
    capabilities,
    issues,
    slottedModels,
    activeSlot,
  };
}
