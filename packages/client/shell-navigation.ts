// SPDX-License-Identifier: LGPL-3.0-only
import {
  errorFeedback,
  type FailureValue,
  failureValue,
  operationFailure,
  operationNotice,
} from "./failure-features.ts";
import type {
  ProjectLocation,
  TaskDestination,
  TaskOpenWitness,
  TaskRecord,
} from "@otk/protocol";
import {
  discoveredRootID,
  entityKey,
  entityRequiresVisibility,
  instanceLabel,
  isAssistantTerminal,
  type ProjectSelectionPhase,
  projectSelectionTransition,
  randomID,
} from "@otk/protocol";
import type { InputGuard } from "./input-guard.ts";
import { actionSuperseded } from "./commands.ts";
import type { CollectionState } from "./collection-state.ts";
import { RequestFailure } from "./failures.ts";
import {
  type Draft,
  draftHasInput,
  draftHasUnsentContent,
  type Drafts,
} from "./drafts.ts";
import {
  type DraftAttentionDestination,
  type PendingDraftLocation,
  resolveDraftAttentionDestination,
} from "./draft-attention.ts";
import type { LocalPromptRecord } from "./prompt-record.ts";
import type { ReloadOwner } from "./reload.ts";
import { sessionKey } from "./index.ts";
import {
  createNavigation,
  type NavigationEntry,
  type NavigationEnvironment,
  type NavigationHistory,
} from "./navigation.ts";
import {
  discoveredPageHash,
  draftHash,
  draftRoute,
  isDiscoveredPage,
  projectHash,
  projectRoute,
  type ProjectSelection,
  rememberedProjectAction,
} from "./project-navigation.ts";
import {
  type DraftOfferCapabilities,
  draftOfferIssues,
} from "./prompt-selection.ts";
import { folderName } from "./project-names.ts";
import type { ServerResources } from "./server-resources.ts";
import type { SessionActions } from "./session-actions.ts";
import {
  type ClientSession,
  hashFor,
  route,
  sameSessionIdentity,
  type Selection,
} from "./session.ts";
import { createState, type StateFactory } from "./state.ts";
import {
  connectionGeneration,
  LOCAL_SIDECAR,
  type SidecarState,
} from "./sidecars.ts";
import { browserEnvironment, type ClientEnvironment } from "./environment.ts";
import {
  buildDraftCreateParams,
  type CreateSessionIntent,
  createTaskNavigation,
  pendingCreationKey,
  type PendingCreationTarget,
  type PendingTaskMember,
  placeDraftInstances,
  sessionCreationOffer,
  type TaskNavigation,
} from "./task-navigation.ts";

export interface ShellNavigationState {
  project?: ProjectSelection;
  discoveredPage?: true;
  /** Metadata interest while the accepted URL's destination is resolving. */
  pendingSelection?: Selection;
  destinationLoad?: {
    title: string;
    phase: "loading" | "unavailable";
    context?: string;
  };
  projectSelection?: ProjectSelectionPhase;
  recoveringPrompt?: string;
  settings: boolean;
  /** Wakes the view observer when a click revisits the current route. */
  revisit: number;
  error: FailureValue;
  history: NavigationHistory;
}

export interface HistoryTarget {
  enabled: boolean;
  label: string;
  state: "live" | "deleted" | "unavailable" | "page" | "unknown";
}

/** A Session map task opens in its owning checkout, not the map's parent. */
export function resolveTaskSelectionTarget(
  project: ProjectSelection,
  task: Pick<TaskRecord, "directory"> | undefined,
  resolveDirectory: (directory: string) => string,
): ProjectSelection {
  if (!task) return project;
  return {
    sidecarId: project.sidecarId,
    directory: resolveDirectory(task.directory),
  };
}

export function historyTarget(
  history: NavigationHistory,
  direction: "back" | "forward",
  lookup: (
    selection: Selection,
  ) => { title: string; project: string; deleted?: boolean } | undefined,
  label: (selection: ProjectSelection) => string = (p) =>
    folderName(p.directory),
): HistoryTarget {
  const entry = history[direction];
  if (!entry) {
    return {
      enabled: false,
      label: `No ${
        direction === "back" ? "earlier" : "later"
      } session in this tab`,
      state: "unknown",
    };
  }
  const to = direction === "back" ? "Back to" : "Forward to";
  const target = (
    destination: string,
    state: HistoryTarget["state"],
  ): HistoryTarget => ({ enabled: true, label: `${to} ${destination}`, state });
  if (entry === "unrecorded") return target("the previous page", "unknown");
  if (!entry.hash) return target("the start page", "page");
  const project = projectRoute(entry.hash);
  if (project) {
    if (isDiscoveredPage(entry.hash)) {
      return target("Discovered sessions", "page");
    }
    return target(`the ${label(project)} project page`, "page");
  }
  const selection = route(entry.hash);
  const live = selection && lookup(selection);
  if (live) {
    const name = `${live.title} in ${live.project}`;
    return live.deleted
      ? target(`${name} (deleted)`, "deleted")
      : target(name, "live");
  }
  const name = entry.title &&
    [entry.title, entry.project].filter(Boolean).join(" in ");
  return target(
    name ? `${name} (unavailable)` : "an unavailable session",
    "unavailable",
  );
}
export interface ShellView {
  selected?: Selection;
  directory?: string;
  loading: boolean;
  settings: boolean;
  connected: boolean;
  finish: number;
  runID?: string;
  /** Authoritative server verdict (`EntityState.counts.unseen > 0`). */
  unseen?: boolean;
}

export interface SeenAcknowledgementToken {
  key: string;
  finish: number;
  runID?: string;
}

/** Decide whether the viewed session needs a `sessions.seen` acknowledgement.
 * Prefers the server's authoritative `unseen` verdict when supplied and skips
 * duplicates while an identical acknowledgement is already in flight. */
export function needsSeenAcknowledgement(input: {
  key: string;
  finish: number;
  runID?: string;
  unseen?: boolean;
  viewedFinish: number;
  viewedRun?: string;
  acknowledging?: SeenAcknowledgementToken;
}): boolean {
  const { acknowledging } = input;
  if (
    acknowledging &&
    acknowledging.key === input.key &&
    acknowledging.finish === input.finish &&
    acknowledging.runID === input.runID
  ) {
    return false;
  }
  if (input.unseen !== undefined) {
    return input.unseen && input.finish > 0;
  }
  return input.finish > input.viewedFinish ||
    Boolean(input.runID && input.runID !== input.viewedRun);
}
type WaitingIdentity = Pick<PendingTaskMember, "id" | "target">;

export interface ConfirmActionOptions {
  title?: string;
  action?: string;
  destructive?: boolean;
}

/** The rendered reply identity and its inclusive native boundary are distinct. */
export interface ForkReplyBoundary {
  messageID: string;
  lastID: string;
}

/** Compare full session selection identity and orientation flags. */
export function sameSelection(
  a: Selection | undefined,
  b: Selection | undefined,
): boolean {
  return a?.sidecarId === b?.sidecarId &&
    a?.sessionID === b?.sessionID &&
    a?.rootID === b?.rootID &&
    a?.metadataOnly === b?.metadataOnly &&
    a?.taskMember === b?.taskMember;
}

/** True for a committed pane, false for a refusal, or quiet supersession. */
export type SessionOpenResult = boolean | typeof actionSuperseded;
type SessionIdentity = Pick<Selection, "sidecarId" | "sessionID">;

export function resolveAssignedTask(input: {
  taskID: string;
  destinationTask?: TaskRecord;
  usePublished?: boolean;
  inboxTasks: readonly TaskRecord[];
  projectTasks?: readonly TaskRecord[];
}): TaskRecord | undefined {
  const { taskID, destinationTask, usePublished, inboxTasks, projectTasks } =
    input;
  const answer = destinationTask?.id === taskID ? destinationTask : undefined;
  return (usePublished ? undefined : answer) ??
    inboxTasks.find(({ id }) => id === taskID) ??
    projectTasks?.find(({ id }) => id === taskID) ??
    answer;
}

export function pendingSelectionChangesPane(
  pending: Selection | undefined,
  current: Selection | undefined,
): boolean {
  return !!pending && !sameSessionIdentity(current, pending);
}

export function shouldSkipRedundantExplicitRevisit(input: {
  explicit: boolean;
  at: number;
  revision: number;
  wasSettings: boolean;
  pendingRoute: boolean;
  failedRoute: boolean;
  pendingOpen: boolean;
  selection: Selection;
  pane?: Selection;
  committedPane?: SessionIdentity;
  currentSelection?: Selection;
  explicitlyAdmitted?: string;
  opened?: () => boolean;
}): boolean {
  const { selection, currentSelection } = input;
  return input.explicit && input.at === input.revision && !input.wasSettings &&
    !input.pendingRoute && !input.failedRoute && !input.pendingOpen &&
    sameSessionIdentity(input.pane, selection) &&
    sameSessionIdentity(input.committedPane, selection) &&
    sameSessionIdentity(currentSelection, selection) &&
    (selection.rootID === undefined ||
      selection.rootID === currentSelection?.rootID) &&
    (selection.metadataOnly === undefined ||
      selection.metadataOnly === currentSelection?.metadataOnly) &&
    (input.explicitlyAdmitted ===
        sessionKey(selection.sidecarId, selection.sessionID) ||
      input.opened?.() === true);
}

export type ProjectLandingState =
  | CollectionState
  | "unselected"
  | "unavailable";

export function resolveProjectLanding(
  selection: ProjectSelectionPhase | undefined,
  contents: CollectionState,
): ProjectLandingState {
  if (selection === "unavailable") return "unavailable";
  if (contents === "loading") return "loading";
  if (contents === "empty") return "empty";
  // A held default lookup must not replace already-known items with a hero.
  if (selection === "loading") return "items";
  return "unselected";
}

export function projectLandingPresentation(input: {
  state: ProjectLandingState;
  progress: string;
  taskCount: number;
  discoveredCount: number;
}): {
  show: boolean;
  signal: "loading" | "rest";
  readout: string;
  showCreateTaskAction: boolean;
  showDiscoveredAction: boolean;
} {
  const rest = {
    show: true,
    signal: "rest",
    showCreateTaskAction: false,
    showDiscoveredAction: false,
  } as const;
  if (input.state === "items") return { ...rest, show: false, readout: "" };
  if (input.state === "loading") {
    return {
      ...rest,
      signal: "loading",
      readout: input.progress || "Loading sessions...",
    };
  }
  if (input.state === "unavailable") {
    return {
      ...rest,
      readout: "Sessions unavailable. Reconnect or choose a different project.",
    };
  }
  if (input.state === "unselected") {
    if (input.taskCount > 0) {
      return {
        ...rest,
        readout: "Choose a task or create a new task.",
        showCreateTaskAction: true,
      };
    }
    if (input.discoveredCount > 0) {
      return {
        ...rest,
        readout:
          "No active tasks yet. Create a task or open Discovered sessions.",
        showCreateTaskAction: true,
        showDiscoveredAction: true,
      };
    }
  }
  return {
    ...rest,
    readout: "No tasks yet. Create a task to start a session.",
    showCreateTaskAction: true,
  };
}

export interface ShellNavigation {
  state: ShellNavigationState;
  taskNavigation: TaskNavigation;
  composerReload: ReloadOwner;
  composer(target: Selection): {
    collapsed(): boolean;
    open(): void;
  };
  projectLanding(): ProjectLandingState;
  destinationLoad(): ShellNavigationState["destinationLoad"];
  pane(): {
    waiting?: PendingTaskMember;
    session?: Selection;
    project?: ProjectSelection;
    welcome?: true;
  };
  /** The shell's committed session pane, absent for non-session views. */
  observePane(selection?: SessionIdentity): void;
  retryDestination(published?: () => void): void;
  subscribe(listener: (state: ShellNavigationState) => void): () => void;
  navigate(selection: Selection): boolean;
  requestOpen(selection: Selection): boolean;
  viewSession(selection: Selection): Promise<boolean>;
  back(): boolean;
  forward(): boolean;
  traverse(direction: "back" | "forward"): Promise<boolean>;
  openProject(project: ProjectSelection): void;
  openAttention(project: ProjectSelection): void;
  openChild(id: string, published?: () => void): Promise<SessionOpenResult>;
  projectHome(): boolean;
  selectTask(project: ProjectSelection, id: TaskRecord["id"]): Promise<void>;
  selectDiscovered(project: ProjectSelection, page?: boolean): Promise<boolean>;
  openSessionInTask(
    target: Selection,
    published?: () => void,
  ): Promise<SessionOpenResult>;
  followMembership(target: Selection): Promise<boolean>;
  close(target?: Selection): Promise<boolean>;
  closeNested(target: Selection): Promise<boolean>;
  remove(target: Selection): Promise<boolean>;
  confirmFork(target: Selection, through?: ForkReplyBoundary): Promise<void>;
  available(input?: ProjectSelection): boolean;
  create(input?: ProjectSelection): Promise<void>;
  createDraft(input?: ProjectSelection): Promise<void>;
  dispatchCreate(intent: CreateSessionIntent): Promise<void>;
  openDraft(
    intent: CreateSessionIntent,
    options?: { slot?: string; mode?: "push" | "replace" },
  ): PendingTaskMember;
  renameDraft(draftID: string, name: string): boolean;
  setDraftPermissionAuto(draftID: string, choice: boolean | null): void;
  discardDraft(draftID: string): Promise<boolean>;
  sendDraft(
    draftID: string,
    deliver?: (selection: Selection, draft: Draft) => Promise<void>,
    capabilities?: DraftOfferCapabilities,
  ): Promise<Selection | undefined>;
  scopeKeyFor(selection: Selection): string;
  readonly draftReload: ReloadOwner;
  recoverDeletedPrompt(
    target: Selection,
    source: LocalPromptRecord,
  ): Promise<void>;
  cancelDeletedRecovery(): void;
  canOpenPendingCreation(target?: PendingCreationTarget): boolean;
  openPendingCreation(target: PendingCreationTarget): boolean;
  retryCreation(waiting?: WaitingIdentity): void;
  cancelCreation(waiting?: WaitingIdentity): void;
  createOffer(): {
    intent: CreateSessionIntent;
    label: string;
  } | undefined;
  showSettings(): void;
  closeSettings(): void;
  fail(error: unknown): void;
  clearError(): void;
  removeServer(id: string): Promise<boolean>;
  observeView(view: ShellView): void;
  start(): void;
  stop(): void;
}
/** The pause after a waiting creation's row turns ready, before its draft
 * moves to the created session. */
export const READY_ROW_PAUSE_MS = 180;
/** Wait out the ready-row pause on the given environment's clock. */
export function readyRowPause(environment: ClientEnvironment): Promise<void> {
  return new Promise((resolve) =>
    environment.setTimeout(resolve, READY_ROW_PAUSE_MS)
  );
}

/** The conversation the shell shows: the pane's session or waiting creation,
 * none while Settings, first-run setup or sign-in covers it. */
export function conversationPane(o: {
  settings: boolean;
  /** The local server's connection. */
  status: SidecarState["status"] | undefined;
  pane(): ReturnType<ShellNavigation["pane"]>;
}): Pick<ReturnType<ShellNavigation["pane"]>, "session" | "waiting"> {
  if (
    o.settings || o.status === "setup required" ||
    o.status === "login required"
  ) return {};
  const { session, waiting } = o.pane();
  return { session, waiting };
}

/** Where to show a session. Its hierarchy is absent while its task is unknown. */
type SessionPlace =
  & Omit<TaskDestination, "hierarchy">
  & Partial<Pick<TaskDestination, "hierarchy">>;
/** One owner for accepted routes, creation intents and viewed-session bookkeeping. */
export function createShellNavigation(o: {
  resources: ServerResources;
  actions: SessionActions;
  guard: InputGuard;
  drafts: Drafts;
  session: Pick<ClientSession, "state" | "open" | "created" | "transcripts">;
  presence(): { focused: boolean; visible: boolean };
  confirm(
    message: string,
    options?: ConfirmActionOptions,
  ): boolean | Promise<boolean>;
  forkReplyTime(at: number): string;
  environment?: NavigationEnvironment;
  /** Clock and timers; the browser page by default. (`environment` is the
   * history/location seam this owner already had.) */
  clientEnvironment?: ClientEnvironment;
  factory?: StateFactory;
  /** Only for synchronous consumers, whose pane reads are already committed. */
  synchronousOpenPane?: boolean;
  reportOperation?: import("./failure-features.ts").OperationReportPort;
}): ShellNavigation {
  const { resources, actions, guard, session } = o;
  const clientEnvironment = o.clientEnvironment ?? browserEnvironment();
  const store = (o.factory ?? createState)<ShellNavigationState>({
    settings: false,
    revisit: 0,
    error: "",
    history: { at: 0 },
  });
  // A helper's text box has its own explicit Open intent. Keep it in the
  // tab checkpoint, independently of the server's D91 roster retention.
  const composers = (o.factory ?? createState)({ opened: [] as string[] });
  let stopped = false,
    revision = 0,
    viewed = "",
    viewedFinish = 0,
    viewedRun: string | undefined,
    viewedRevisit = 0,
    acknowledging: SeenAcknowledgementToken | undefined;
  type DeletedRecovery = { source: LocalPromptRecord; signal: AbortSignal };
  type PendingCreation = {
    row: PendingTaskMember;
    controller?: AbortController;
    waitFor?: NonNullable<
      import("@otk/protocol").RpcParams<"tasks.createSession">["waitFor"]
    >;
    at: number;
    dismiss?: void | (() => void);
    recovery?: DeletedRecovery;
    lastSend?: {
      deliver?: (selection: Selection, draft: Draft) => Promise<void>;
      capabilities?: DraftOfferCapabilities;
    };
  };
  const creations = new Map<string, PendingCreation>();
  const draftRedirects = new Map<string, Selection>();
  const adoptedScopeKeys = new Map<string, string>();
  let recoveryController: AbortController | undefined;
  // History can reopen a task without recording a new explicit D76 open.
  type RouteCause = "default" | "explicit" | "history" | "restore";
  type RetentionIntent = {
    // null is proven unassigned; undefined still needs destination proof.
    proof?: TaskOpenWitness | null;
    requested?: true;
  };
  let routeCause: RouteCause = "default";
  type SessionOpen = {
    target: Selection;
    eligible?: true;
    result?: SessionOpenResult;
    publications: (() => void)[];
    completion: PromiseWithResolvers<SessionOpenResult>;
  };
  // Lookup retirement and pane commitment are independent boundaries.
  let pendingOpen: SessionOpen | undefined;
  let committedPane: SessionIdentity | undefined;
  let explicitlyAdmitted: string | undefined;
  let routeOpen: { hash: string; capture(open: SessionOpen): void } | undefined;
  let capturedDestination: TaskDestination | undefined;
  let closingToTaskHome = false;
  let attentionIntent: boolean | undefined;
  let behindSettings:
    | { entry: NavigationEntry; cause: RouteCause; retention?: RetentionIntent }
    | undefined;
  let failedRoute:
    | { target: Selection; cause: RouteCause; retention?: RetentionIntent }
    | undefined;
  let pendingRoute: {
    target: Selection;
    cause: RouteCause;
    at: number;
    connection?: number;
    retention?: RetentionIntent;
    open?: SessionOpen;
    destination?: TaskDestination;
    previewed?: true;
    /** Shown from the session's own record; its task is still unknown. */
    placed?: true;
    completion: PromiseWithResolvers<boolean>;
  } | undefined;
  let preConnectProjectPreview: {
    at: number;
    target: ProjectSelection;
    selection: Selection;
  } | undefined;
  let pendingSessionSelection: { value: Selection | undefined } | undefined;
  const currentSelection = (): Selection | undefined =>
    pendingSessionSelection
      ? pendingSessionSelection.value
      : session.state.selection;
  const openSelection = (next?: Selection): void => {
    const token = { value: next };
    pendingSessionSelection = token;
    session.open(next);
    queueMicrotask(() => {
      if (pendingSessionSelection === token) {
        pendingSessionSelection = undefined;
      }
    });
  };
  let deferredView: ShellView | undefined;
  let pendingTask: {
    project: ProjectSelection;
    id: string;
    preferred?: string;
    previewed?: Selection;
    at: number;
    connection?: number;
  } | undefined;
  const advanceIntent = (keepWaiting = false): number => {
    const at = ++revision;
    settleOpen(pendingOpen, actionSuperseded);
    viewedRevisit = store.state.revisit;
    if (!keepWaiting) taskNavigation.selectWaiting();
    behindSettings = undefined;
    failedRoute = undefined;
    if (pendingRoute) {
      pendingRoute.completion.resolve(false);
      pendingRoute = undefined;
    }
    preConnectProjectPreview = undefined;
    deferredView = undefined;
    pendingTask = undefined;
    store.update((draft) => {
      if (draft.pendingSelection !== undefined) delete draft.pendingSelection;
      if (draft.destinationLoad !== undefined) delete draft.destinationLoad;
    });
    return at;
  };
  const findTask = (
    p: { sidecarId: string; directory?: string },
    taskID: string,
    destinationTask?: TaskRecord,
    usePublished?: boolean,
  ) => {
    const inbox = resources.inbox(p.sidecarId);
    return resolveAssignedTask({
      taskID,
      destinationTask,
      usePublished,
      inboxTasks: inbox.state.inbox.tasks,
      projectTasks: p.directory !== undefined
        ? inbox.projectTasks(p.directory)
        : undefined,
    });
  };
  const taskNavigation = createTaskNavigation(
    findTask,
    o.factory,
    {
      entry: (p, id) => resources.entry(p.sidecarId, id),
      record: (p, id) => resources.sessionRecord?.(p.sidecarId, id),
      title: (p, id) => resources.sessionTitle?.(p.sidecarId, id),
      entities: (p) => resources.entities(p.sidecarId),
      opened: (p) => resources.inbox(p.sidecarId).openedMarks(p.directory),
    },
  );
  resources.bindTaskNavigation?.(taskNavigation);
  const pendingProject = (): ProjectSelection | undefined => {
    const entry = navigation.current();
    return entry && !entry.page && !entry.draft &&
        !isDiscoveredPage(entry.hash) && !draftRoute(entry.hash)
      ? projectRoute(entry.hash)
      : undefined;
  };
  const fail = (error: unknown): void => {
    if (o.reportOperation) {
      o.reportOperation(operationFailure(error));
      return;
    }
    if (resources.ownsFailure?.(error)) return;
    store.update((draft) => {
      draft.error = failureValue(error);
    });
  };
  const clearError = (): void =>
    store.update((draft) => {
      draft.error = "";
    });
  let locations: readonly ProjectLocation[] = [];
  let locationsReady = false;
  let resolution: {
    at: number;
    connection: number;
    outcome: "pending" | "failed" | "complete";
    remembered?: Selection;
    previewed?: Selection;
  } | undefined;
  let projectIntent: {
    at: number;
    target: ProjectSelection;
    attention?: boolean;
  } | undefined;
  const presentation = (
    p: ProjectSelection,
    repoID?: string,
  ): ProjectSelection => ({
    ...p,
    directory: resources.projectDirectory?.(p.sidecarId, p.directory, repoID) ??
      p.directory,
  });
  const loadDestination = (title: string, context?: string): void => {
    store.update((draft) => {
      const existing = draft.destinationLoad;
      if (
        existing &&
        existing.phase === "loading" &&
        existing.title === title &&
        existing.context === context
      ) return;
      draft.destinationLoad = {
        title,
        phase: "loading",
        ...(context ? { context } : {}),
      };
    });
  };
  const resumeDestination = (published?: () => void): void => {
    if (store.state.destinationLoad?.phase !== "unavailable") return;
    const at = revision;
    store.update((draft) => {
      if (draft.destinationLoad) draft.destinationLoad.phase = "loading";
    });
    if (
      published && at === revision && !store.state.settings &&
      destinationLoad()?.phase === "loading"
    ) published();
  };
  const finishDestination = (): void => {
    store.update((draft) => {
      if (draft.destinationLoad) delete draft.destinationLoad;
    });
  };
  const failDestination = (title: string, context?: string): void => {
    store.update((draft) => {
      const resolvedContext = draft.destinationLoad?.context ?? context;
      draft.destinationLoad = {
        title: draft.destinationLoad?.title ?? title,
        phase: "unavailable",
        ...(resolvedContext ? { context: resolvedContext } : {}),
      };
    });
  };
  // This browser's accepted choices remain authoritative across older preference
  // broadcasts, RPC completion and reconnect. Persistence restores them on reload.
  const acceptedLocations = new Map<string, {
    location: ProjectLocation;
    persistence: "pending" | "saved" | "failed";
  }>();
  const locationKey = (p: ProjectSelection) =>
    JSON.stringify([p.sidecarId, presentation(p).directory]);
  const persistedLocation = (p: ProjectSelection) =>
    locations.toReversed().find((location) =>
      location.sidecarId === p.sidecarId &&
      presentation(location).directory === presentation(p).directory
    );
  const cachedLocation = (p: ProjectSelection) =>
    resources.localCache?.(LOCAL_SIDECAR)?.roster?.projectLocations
      ?.toReversed().find((location) =>
        location.sidecarId === p.sidecarId &&
        presentation(location).directory === presentation(p).directory
      );
  const lastLocation = (p: ProjectSelection) =>
    acceptedLocations.get(locationKey(p))?.location ?? persistedLocation(p) ??
      (!locationsReady ? cachedLocation(p) : undefined);
  const remember = (p: ProjectSelection, sessionID?: string) => {
    const key = locationKey(p);
    // A task route can carry extra fields; only persist the project location.
    const location: ProjectLocation = {
      sidecarId: p.sidecarId,
      directory: p.directory,
      sessionID,
    };
    const previous = acceptedLocations.get(key);
    if (
      previous && previous.location.sessionID === sessionID &&
      previous.persistence !== "failed"
    ) return;
    const record = {
      location,
      persistence: "pending" as "pending" | "saved" | "failed",
    };
    acceptedLocations.set(key, record);
    if (persistedLocation(p)?.sessionID === sessionID) {
      record.persistence = "saved";
      return;
    }
    void resources.rememberLocation(location).then(() => {
      record.persistence = "saved";
    }).catch((error) => {
      record.persistence = "failed";
      fail(error);
    });
  };
  // ServerResources owns the entries and accepts/rejects their frames. Its
  // last-good index alone does not say which connection supplied the baseline.
  const indexBaselines = new Map<string, number>();
  const releaseLocations = resources.observe({
    removed(id) {
      indexBaselines.delete(id);
    },
    sessions(id, sessionIDs) {
      if (
        pendingRoute?.target.sidecarId === id &&
        (!pendingRoute.previewed || pendingRoute.placed) &&
        sessionIDs.length > 0
      ) previewCachedSessionRoute(pendingRoute);
      previewPendingProject(id);
    },
    cache(id, kind) {
      if (kind === "cleared") {
        if (pendingRoute?.previewed && pendingRoute.target.sidecarId === id) {
          pendingRoute.previewed = pendingRoute.placed = undefined;
          openSelection();
          taskNavigation.accept();
          project();
          loadDestination(pendingRoute.target.sessionID);
        }
        if (pendingTask?.previewed && pendingTask.project.sidecarId === id) {
          const { project: target, id: taskID } = pendingTask;
          retireTaskPreview(pendingTask);
          loadDestination(findTask(target, taskID)?.name ?? "Task");
        }
        if (
          preConnectProjectPreview?.at === revision &&
          preConnectProjectPreview.target.sidecarId === id
        ) {
          const target = preConnectProjectPreview.target;
          preConnectProjectPreview = undefined;
          openSelection();
          taskNavigation.accept({ ...presentation(target), kind: "project" });
          project(target);
          loadDestination(
            resources.checkoutLabel(target.sidecarId, target.directory),
            target.directory,
          );
        }
        return;
      }
      if (pendingRoute?.target.sidecarId === id) {
        previewCachedSessionRoute(pendingRoute);
      }
      if (!previewPendingProject(id)) resolveProject();
    },
    frame(id, frame, accepted) {
      if (
        frame.t === "welcome" ||
        (!accepted &&
          (frame.t === "index.snapshot" || frame.t === "index.patch"))
      ) {
        indexBaselines.delete(id);
      } else if (frame.t === "index.snapshot") {
        const server = resources.server(id);
        if (server?.status === "connected" || server?.attaching) {
          // View-acknowledging transports publish a baseline before reporting
          // connected.
          indexBaselines.set(id, connectionGeneration(server));
        }
      }
      if (id === LOCAL_SIDECAR && frame.t === "prefs") {
        locations = frame.prefs.shellLayout.projectLocations ?? [];
        locationsReady = true;
      }
      if (id === LOCAL_SIDECAR && frame.t === "welcome") {
        for (const record of acceptedLocations.values()) {
          if (record.persistence === "failed") {
            remember(record.location, record.location.sessionID);
          }
        }
      }
      if (frame.t === "prefs" || frame.t === "welcome") resolveProject();
      if (
        frame.t === "inbox.patch" || frame.t === "inbox.snapshot" ||
        frame.t === "index.patch" || frame.t === "index.snapshot"
      ) {
        const current = taskNavigation.follow();
        const remembered = rememberedPending();
        const closedTasks = new Set(
          resources.inbox(id).state.inbox.tasks.filter((task) => task.closed)
            .map((task) => task.id),
        );
        const closedLocation = (location: ProjectLocation) => {
          if (location.sidecarId !== id || !location.sessionID) return;
          if (
            remembered?.sidecarId === id &&
            remembered.sessionID === location.sessionID
          ) return;
          const owner = resources.entry(id, location.sessionID)?.hierarchy
            ?.taskID;
          if (owner && closedTasks.has(owner)) remember(location);
        };
        for (const location of locations) closedLocation(location);
        for (const { location } of acceptedLocations.values()) {
          closedLocation(location);
        }
        if (
          !remembered && !projectPreviewPending() &&
          current?.kind === "task" && current.sidecarId === id &&
          closedTasks.has(current.taskID)
        ) {
          const target = current;
          guard.release({ draft: "kept" });
          remember(target);
          projectPage(target, "replace");
        } else if (
          !pendingRoute && !pendingTask?.previewed && !remembered &&
          !projectPreviewPending()
        ) {
          reconcileMembership(id);
        }
        if (remembered?.sidecarId === id && previewRemembered(remembered)) {
          if (resolution?.at === revision) {
            resolution.previewed = actions.family(remembered);
          }
          finishDestination();
        } else {
          previewPendingProject(id);
        }
      }
    },
  });
  const releaseConnection = resources.sidecars.subscribe(() => {
    if (pendingRoute) resolveSessionRoute(pendingRoute);
    if (pendingTask) resolveTask(pendingTask);
    resolveProject();
  });
  let currentProject: ProjectSelection | undefined;
  const project = (value?: ProjectSelection): void => {
    value = value && presentation(value);
    // Observing a view is not a new navigation intent. TranscriptScopes owns
    // membership/demand; navigation publishes only a changed project identity.
    if (
      currentProject?.sidecarId === value?.sidecarId &&
      currentProject?.directory === value?.directory
    ) return;
    currentProject = value;
    store.update((draft) => {
      draft.project = value;
    });
  };
  /** Accepted member identity comes from the owner, never the URL or transcript. */
  function reconcileMembership(sidecarId: string): void {
    const current = taskNavigation.follow();
    if (current?.sidecarId !== sidecarId || !current.member) return;
    const selected = current.member;
    const hierarchy = resources.entry(sidecarId, selected)?.hierarchy;
    const member = hierarchy?.membership;
    if (!member || member.kind === "pending") return;
    const directory = member.kind === "assigned"
      ? member.taskDirectory
      : hierarchy?.rootDirectory;
    if (!directory) return;
    const next = presentation({ sidecarId, directory });
    const same = current.directory === next.directory;
    if (member.kind === "assigned") {
      if (same && current.kind === "task" && current.taskID === member.taskID) {
        return;
      }
      taskNavigation.accept({
        ...next,
        kind: "task",
        taskID: member.taskID,
        member: selected,
      });
    } else {
      if (
        same && current.kind === "discovered" ||
        taskNavigation.current().task?.sessions.includes(member.rootID)
      ) return;
      taskNavigation.accept({ ...next, kind: "discovered", member: selected });
    }
    project(next);
    remember(next, selected);
  }
  const closeSettings = (): void =>
    store.update((draft) => {
      draft.settings = false;
    });
  const observeProject = (target: ProjectSelection, ready: boolean): void => {
    const key = `project/${target.sidecarId}/${target.directory}`;
    if (!ready || viewed === key) return;
    viewed = key;
    void resources.inbox(target.sidecarId).openProject(target.directory).catch(
      fail,
    );
  };
  function previewCachedSessionRoute(
    attempt: NonNullable<typeof pendingRoute>,
  ): boolean {
    if (
      attempt.cause === "history" || attempt.destination ||
      attempt.at !== revision || store.state.settings ||
      !attempt.placed && (attempt.previewed ||
          sameSessionIdentity(currentSelection(), attempt.target))
    ) return false;
    const cached = resources.cachedSessionPreview?.(attempt.target);
    if (!cached) return placeSessionRoute(attempt);
    delete attempt.placed;
    attempt.previewed = true;
    publishSession(
      attempt.target,
      previewPlace(attempt.target, cached.destination),
      false,
    );
    return true;
  }
  /** Saved places do not know about deletions; the session's record does. */
  function previewPlace(
    { sidecarId, sessionID }: Selection,
    place: SessionPlace,
  ): SessionPlace {
    return resources.sessionRecord?.(sidecarId, sessionID)?.deleted
      ? { ...place, deleted: true }
      : place;
  }
  /** Until an index or a cached project places the session, its own record
   * says which folder it belongs to. That is enough to show and use it. */
  function placeSessionRoute(
    attempt: NonNullable<typeof pendingRoute>,
  ): boolean {
    const { sidecarId, sessionID } = attempt.target;
    if (attempt.placed || resources.metadataEntry(sidecarId, sessionID)) {
      return false;
    }
    const record = resources.sessionRecord?.(sidecarId, sessionID);
    if (!record) return false;
    attempt.placed = attempt.previewed = true;
    publishSession(
      attempt.target,
      previewPlace(attempt.target, { directory: record.directory }),
      false,
    );
    return true;
  }
  function previewPendingProject(id: string): boolean {
    if (
      !resolution || resolution.at !== revision ||
      resolution.outcome !== "pending" || resolution.previewed ||
      projectIntent?.attention || store.state.settings
    ) return false;
    const value = projectIntent?.at === revision
      ? projectIntent.target
      : pendingProject();
    if (!value || value.sidecarId !== id) return false;
    const target = { sidecarId: value.sidecarId, directory: value.directory };
    const preferred = lastLocation(target)?.sessionID;
    const cached = resources.cachedProjectPreview?.(target, preferred);
    if (!cached) return false;
    const previewSelection = actions.family(cached.selection);
    resolution.previewed = previewSelection;
    store.update((draft) => draft.pendingSelection = previewSelection);
    publishSession(
      previewSelection,
      previewPlace(previewSelection, cached.destination),
      false,
    );
    return true;
  }
  function previewCachedProjectRoute(
    target: ProjectSelection,
    explicitAttention?: boolean,
  ): boolean {
    if (explicitAttention) return false;
    if (preConnectProjectPreview?.at === revision) return true;
    if (currentSelection()) return false;
    const preferred = lastLocation(target)?.sessionID;
    const cached = resources.cachedProjectPreview?.(target, preferred);
    if (!cached) return false;
    const previewSelection = actions.family(cached.selection);
    preConnectProjectPreview = {
      at: revision,
      target,
      selection: previewSelection,
    };
    store.update((draft) => draft.pendingSelection = previewSelection);
    publishSession(
      previewSelection,
      previewPlace(previewSelection, cached.destination),
      false,
    );
    return true;
  }
  function admitSessionRoute(
    target: Selection,
    cause: RouteCause,
    destination?: TaskDestination,
    captureOpen?: (open: SessionOpen) => void,
    resumeRetention?: RetentionIntent,
  ): Promise<boolean> {
    if (cause !== "explicit") explicitlyAdmitted = undefined;
    const open = cause === "explicit"
      ? pendingOpen = {
        target,
        publications: [],
        completion: Promise.withResolvers<SessionOpenResult>(),
      }
      : undefined;
    const attempt: NonNullable<typeof pendingRoute> = {
      target,
      cause,
      at: revision,
      destination,
      open,
      retention: cause === "explicit" ? resumeRetention ?? {} : undefined,
      completion: Promise.withResolvers<boolean>(),
    };
    pendingRoute = attempt;
    if (open) captureOpen?.(open);
    const entry = resources.metadataEntry(target.sidecarId, target.sessionID);
    const { task, membership } = sessionDestination(target, destination);
    const previous = currentSelection();
    const alreadyShown = previous?.sidecarId === target.sidecarId &&
      previous.sessionID === target.sessionID;
    const retention = attempt.retention;
    if (retention && retention.proof === undefined) {
      retention.proof = openWitness(membership, task);
    }
    const openLocally = cause === "explicit" && !entry?.deleted &&
      entry?.hierarchy?.ancestry === "complete" &&
      retention && !retention.requested &&
      (retention.proof === null && membership?.kind === "unassigned" ||
        !!retention.proof && !!task && !task.closed &&
          task.id === retention.proof.id);
    if (
      destination || cause !== "restore" &&
        entry?.hierarchy?.ancestry === "complete" && !task?.closed
    ) {
      publishSession(target, destination, false);
      makeOpenEligible(open);
      if (openLocally) {
        retention.requested = true;
        void setOpened(target, true, retention.proof ?? undefined).catch(fail);
      }
    } else if (!alreadyShown && !previewCachedSessionRoute(attempt)) {
      if (previous) openSelection();
      loadDestination(
        entry?.title ??
          resources.sessionTitle?.(target.sidecarId, target.sessionID) ??
          target.sessionID,
      );
    }
    resolveSessionRoute(attempt);
    return attempt.completion.promise;
  }
  function findDraftByID(draftID: string): PendingCreation | undefined {
    for (const pending of creations.values()) {
      if (pending.row.id === draftID) return pending;
    }
  }
  function dropEmptyDrafts(keepDraftID?: string): void {
    for (const [key, pending] of [...creations]) {
      if (pending.row.phase !== "draft" || pending.row.id === keepDraftID) {
        continue;
      }
      const draftKey = sessionKey(
        pending.row.target.sidecarId,
        pending.row.id,
      );
      if (
        typeof pending.row.permissionAuto === "boolean" ||
        draftHasInput(o.drafts.current(draftKey))
      ) continue;
      creations.delete(key);
      taskNavigation.waiting(pending.row.target);
      o.drafts.drop(draftKey);
    }
  }
  function showTaskHome(target: ProjectSelection, taskID: string): void {
    taskNavigation.accept({ ...presentation(target), kind: "task", taskID });
    openSelection();
    project(target);
  }
  function retireTaskPreview(attempt: NonNullable<typeof pendingTask>): void {
    if (!attempt.previewed) return;
    delete attempt.previewed;
    deferredView = undefined;
    showTaskHome(attempt.project, attempt.id);
  }
  function previewTaskSession(target: ProjectSelection, taskID: string) {
    const task = findTask(target, taskID);
    if (task?.closed) return;
    const { sidecarId } = target;
    const tabs = resources.tabs(target);
    const opened = resources.inbox(sidecarId).openedMarks(target.directory);
    // While tab membership is loading, the cache can confirm an exact opened
    // member from the task record even if the tabs cannot yet place it.
    const sessionID = tabs.sessionFor(taskID) ??
      [task?.reopenSession, ...(task?.sessions ?? [])].find((id) =>
        id !== undefined && opened.has(id)
      );
    if (!sessionID) return;
    const selection = actions.family({ sidecarId, sessionID });
    const entry = resources.metadataEntry(sidecarId, sessionID);
    if (entry?.deleted) return;
    const destination = entry?.hierarchy?.ancestry === "complete"
      ? undefined
      : (resources.cachedSessionPreview?.(selection)?.destination ??
        resources.cachedProjectPreview?.(target, sessionID)?.destination);
    if (!destination && entry?.hierarchy?.ancestry !== "complete") return;
    const resolved = sessionDestination(selection, destination);
    if (
      resolved.deleted || resolved.task?.closed ||
      resolved.membership?.kind !== "assigned" ||
      resolved.membership.taskID !== taskID
    ) return;
    return { selection, destination };
  }
  function applyRoute(
    hash: string,
    entry: NavigationEntry,
    source: "command" | "history" | "start",
    retention?: RetentionIntent,
  ) {
    const opening = source === "command" && routeOpen?.hash === hash
      ? routeOpen
      : undefined;
    if (opening) routeOpen = undefined;
    const draftTarget = draftRoute(hash);
    dropEmptyDrafts(draftTarget?.draftID);
    const discovered = isDiscoveredPage(hash);
    store.update((draft) => {
      draft.discoveredPage = discovered ? true : undefined;
      draft.projectSelection = projectSelectionTransition(
        draft.projectSelection,
        {
          type: projectRoute(hash) && !entry.page && !entry.draft &&
              !discovered && !draftTarget
            ? "lookup"
            : "route-away",
        },
      );
      draft.settings = false;
    });
    const target = route(hash),
      projectTarget = projectRoute(hash),
      previous = session.state.selection;
    const changes = target?.sidecarId !== previous?.sidecarId ||
      target?.sessionID !== previous?.sessionID;
    const server = target?.sidecarId ?? projectTarget?.sidecarId ??
      draftTarget?.sidecarId;
    store.update((draft) => {
      draft.pendingSelection = target && server && resources.server(server)
        ? target
        : undefined;
    });
    if (draftTarget) {
      if (!resources.server(draftTarget.sidecarId)) {
        fail(errorFeedback(
          "The URL refers to an unknown server. Add it in Settings.",
          { actionLabel: "Opening draft session" },
        ));
        openSelection();
        taskNavigation.accept();
        project();
      } else {
        const redirected = draftRedirects.get(draftTarget.draftID);
        if (redirected) {
          navigate(redirected, "replace");
          return;
        }
        const pending = findDraftByID(draftTarget.draftID);
        const draftProject = presentation({
          sidecarId: draftTarget.sidecarId,
          directory: draftTarget.directory,
        });
        if (!pending) {
          projectPage(draftProject, "replace");
          fail(errorFeedback(
            "That draft session is no longer open.",
            { actionLabel: "Opening draft session", target: draftProject },
          ));
          return;
        }
        clearError();
        pendingRoute = undefined;
        const t = pending.row.target;
        taskNavigation.accept(
          t.kind === "task"
            ? { ...draftProject, kind: "task", taskID: t.taskID }
            : { ...draftProject, kind: "project" },
        );
        taskNavigation.selectWaiting(pending.row.id);
        openSelection();
        project(draftProject);
      }
      if (changes) guard.clear();
      return;
    }
    if (!target && !projectTarget && /^#\/[^/]+\//.test(hash)) {
      fail(errorFeedback(
        "This session link is from an older version. Open Sessions to choose a session.",
        { actionLabel: "Opening session link" },
      ));
      openSelection();
      taskNavigation.accept();
      project();
    } else if (server && !resources.server(server)) {
      fail(errorFeedback(
        "The URL refers to an unknown server. Add it in Settings.",
        { actionLabel: "Opening session link" },
      ));
      openSelection();
      taskNavigation.accept();
      project();
    } else {
      clearError();
      if (target) {
        void admitSessionRoute(
          target,
          source === "start"
            ? "restore" as const
            : source === "history"
            ? "history" as const
            : routeCause,
          capturedDestination,
          opening?.capture,
          retention,
        );
      } else if (projectTarget && entry.taskID && !closingToTaskHome) {
        pendingRoute = undefined;
        const preview = previewTaskSession(projectTarget, entry.taskID);
        const attempt = pendingTask = {
          project: projectTarget,
          id: entry.taskID,
          preferred: resources.tabs(projectTarget).rememberedFor(entry.taskID),
          previewed: preview?.selection,
          at: revision,
        };
        if (preview) {
          publishSession(preview.selection, preview.destination, false);
        } else {
          showTaskHome(projectTarget, entry.taskID);
          loadDestination(
            findTask(projectTarget, entry.taskID)?.name ??
              taskNavigation.current().task?.name ?? "Task",
          );
        }
        resolveTask(attempt);
      } else {
        pendingRoute = undefined;
        taskNavigation.accept(
          projectTarget &&
            {
              ...presentation(projectTarget),
              ...(entry.taskID
                ? { kind: "task", taskID: entry.taskID } as const
                : { kind: discovered ? "discovered" : "project" } as const),
            },
        );
        openSelection();
        project(projectTarget);
      }
      if (projectTarget) {
        if (!entry.taskID && !entry.page && !discovered) {
          resolveProject(projectTarget, attentionIntent);
        }
        observeProject(
          projectTarget,
          resources.connected(projectTarget.sidecarId),
        );
      }
    }
    if (changes) guard.clear();
  }
  const navigation = createNavigation({
    intent: advanceIntent,
    apply: applyRoute,
    accept: () => true,
  }, o.environment);
  const releaseHistory = navigation.subscribe(() => {
    const history = navigation.history();
    store.update((draft) => {
      draft.history = history;
    });
  });
  const setOpened = (
    target: Selection,
    opened: boolean,
    task?: TaskOpenWitness,
  ) =>
    resources.inbox(target.sidecarId).setOpened(
      target.sessionID,
      opened,
      resources.metadataEntry(target.sidecarId, target.sessionID)?.title,
      task,
    );
  const composer: ShellNavigation["composer"] = (target) => {
    const { sidecarId, sessionID } = target;
    const key = sessionKey(sidecarId, sessionID);
    const current = () =>
      session.state.selection?.sidecarId === sidecarId &&
      session.state.selection?.sessionID === sessionID;
    const helper = () =>
      !!target.rootID || current() &&
        !!actions.info()?.parentID;
    const opened = () => composers.state.opened.includes(key);
    return {
      collapsed: () => helper() && !opened(),
      open() {
        if (current() && helper() && !opened()) {
          composers.update((state) => {
            state.opened.push(key);
          });
        }
      },
    };
  };
  function restoredDestination(
    target: Selection,
    connection: number,
  ): TaskDestination | undefined {
    if (indexBaselines.get(target.sidecarId) !== connection) return;
    const entry = resources.entry(target.sidecarId, target.sessionID);
    const hierarchy = entry?.hierarchy;
    // Fresh published proof can already answer the same destination read.
    if (
      !entry?.directory || entry.deleted ||
      !hierarchy ||
      discoveredRootID(hierarchy) !== (target.rootID ?? target.sessionID)
    ) return;
    return { directory: entry.directory, hierarchy };
  }
  function sessionDestination(
    target: Selection,
    destination?: SessionPlace | null,
  ) {
    const id = target.sidecarId;
    const indexed = resources.metadataEntry(id, target.sessionID);
    // A request begun before the baseline may describe the leaf in isolation.
    // Only the exact member's published proof can refine that answer.
    const answer = destination?.hierarchy;
    const published = indexed?.hierarchy;
    const usePublished = !!published && published.ancestry === "complete" &&
      (!answer || answer.ancestry !== "complete" ||
        target.rootID === published.rootID && target.rootID !== answer.rootID);
    const hierarchy = usePublished ? published : answer ?? published;
    const member = hierarchy?.membership;
    const assigned = member?.kind === "assigned" ? member : undefined;
    const directoryHint = destination?.directory ?? hierarchy?.rootDirectory ??
      indexed?.directory ?? store.state.project?.directory;
    const task = assigned && findTask(
      { sidecarId: id, directory: directoryHint },
      assigned.taskID,
      destination?.task,
      usePublished,
    );
    const root = assigned ? undefined : discoveredRootID(hierarchy);
    const directory = task?.directory ?? assigned?.taskDirectory ??
      (root
        ? hierarchy?.rootDirectory ?? resources.entry(id, root)?.directory
        : undefined) ??
      destination?.directory ?? indexed?.directory;
    return {
      task,
      membership: member,
      root,
      directory,
      deleted: destination?.deleted ?? indexed?.deleted,
    };
  }
  function openWitness(
    membership: TaskDestination["hierarchy"]["membership"],
    task?: TaskRecord,
  ): TaskOpenWitness | null | undefined {
    if (membership?.kind === "unassigned") return null;
    if (membership?.kind === "assigned" && task?.id === membership.taskID) {
      return { id: task.id, closeRevision: task.closeRevision ?? 0 };
    }
  }
  function publishSession(
    target: Selection,
    destination: SessionPlace | null | undefined,
    verified: boolean,
  ): void {
    const { sidecarId, sessionID } = target;
    const { task, membership, root, directory, deleted } = sessionDestination(
      target,
      destination,
    );
    // Membership already proves the task location while its record is loading.
    const taskID = task?.id ??
      (membership?.kind === "assigned" ? membership.taskID : undefined);
    const location = directory && presentation({ sidecarId, directory });
    taskNavigation.accept(
      location
        ? taskID ? { ...location, kind: "task", taskID, member: sessionID } : {
          ...location,
          kind: root ? "discovered" : "project",
          member: sessionID,
        }
        : undefined,
    );
    project(location || undefined);
    const selection: Selection = {
      ...target,
      ...(deleted ? { metadataOnly: true as const } : {}),
      ...(taskID ? { taskMember: true as const } : {}),
    };
    if (!sameSelection(currentSelection(), selection)) {
      openSelection(selection);
    }
    finishDestination();
    if (verified && location) remember(location, sessionID);
  }
  function settleOpen(
    open: SessionOpen | undefined,
    result: SessionOpenResult,
  ) {
    if (!open || pendingOpen !== open) return;
    pendingOpen = undefined;
    open.result = result;
    const publications = open.publications.splice(0);
    open.completion.resolve(result);
    if (result === true) { for (const published of publications) published(); }
  }
  function matchOpenPane() {
    const open = pendingOpen;
    if (open?.eligible && sameSessionIdentity(committedPane, open.target)) {
      settleOpen(open, true);
    }
  }
  function observePane(selection?: SessionIdentity) {
    if (
      !selection ||
      explicitlyAdmitted !==
        sessionKey(selection.sidecarId, selection.sessionID)
    ) {
      explicitlyAdmitted = undefined;
    }
    committedPane = selection && {
      sidecarId: selection.sidecarId,
      sessionID: selection.sessionID,
    };
    matchOpenPane();
  }
  /** Local route proof or the accepted destination can make this Open eligible. */
  function makeOpenEligible(open?: SessionOpen) {
    if (!open || pendingOpen !== open) return;
    open.eligible = true;
    if (o.synchronousOpenPane) {
      observePane(store.state.settings ? undefined : pane().session);
    } else matchOpenPane();
  }
  function replayDeferredView(): void {
    const replay = deferredView;
    deferredView = undefined;
    if (replay) api.observeView(replay);
  }
  function rememberedPending(): Selection | undefined {
    return resolution?.at === revision && resolution.outcome !== "complete"
      ? resolution.remembered
      : undefined;
  }
  function projectPreviewPending(): boolean {
    return preConnectProjectPreview?.at === revision ||
      (resolution?.at === revision && resolution.outcome !== "complete" &&
        !!resolution.previewed);
  }
  function previewRemembered(target: Selection): boolean {
    // Only show a cached exact destination. Its transcript owner acquires
    // held content independently of the in-flight project-default proof.
    const row = resources.metadataEntry(target.sidecarId, target.sessionID);
    if (row?.hierarchy?.ancestry !== "complete" || row.deleted) return false;
    if (
      !resources.inbox(target.sidecarId).openedMarks().has(target.sessionID)
    ) {
      return false;
    }
    const sessionTarget = actions.family(target);
    const current = currentSelection();
    if (
      current?.sessionID !== target.sessionID ||
      current.sidecarId !== target.sidecarId
    ) {
      publishSession(sessionTarget, undefined, false);
    }
    return true;
  }
  function resolveSessionRoute(
    attempt: NonNullable<typeof pendingRoute>,
  ): void {
    const { target, cause, retention } = attempt, id = target.sidecarId;
    if (!resources.connected(id) || attempt.at !== revision) return;
    const connection = resources.server(id)?.connectionVersion ?? 0;
    if (attempt.connection === connection) return;
    attempt.connection = connection;
    const rpc = resources.sidecars.connection(id).rpc;
    const current = () =>
      pendingRoute === attempt && attempt.at === revision &&
      resources.connected(id) &&
      (resources.server(id)?.connectionVersion ?? 0) === connection;
    const retire = () => {
      pendingRoute = undefined;
      failedRoute = { target, cause, retention };
      if (attempt.previewed) {
        openSelection();
        taskNavigation.accept();
        project();
      }
      failDestination(
        resources.metadataEntry(id, target.sessionID)?.title ??
          resources.sessionTitle?.(id, target.sessionID) ?? target.sessionID,
      );
      attempt.completion.resolve(false);
      settleOpen(attempt.open, false);
    };
    void (async () => {
      const destination = attempt.destination ??
        (cause === "restore"
          ? restoredDestination(target, connection)
          : undefined) ??
        await rpc.call("tasks.destination", { sessionID: target.sessionID });
      if (!current()) return;
      if (
        !destination && cause === "explicit" &&
        !resources.entry(id, target.sessionID)
      ) {
        retire();
        return;
      }
      const { task, deleted, membership } = sessionDestination(
        target,
        destination,
      );
      if (retention && retention.proof === undefined && destination) {
        retention.proof = openWitness(membership, task);
      }
      const witness = retention?.proof;
      if (
        task?.closed && (cause === "default" ||
          cause === "explicit" && (witness?.id !== task.id ||
              witness.closeRevision !== (task.closeRevision ?? 0)))
      ) {
        projectPage({ sidecarId: id, directory: task.directory }, "replace");
        return;
      }
      if (task?.closed) {
        await rpc.call("tasks.open", {
          id: task.id,
          sessionID: target.sessionID,
          closeRevision: task.closeRevision ?? 0,
          explicit: cause === "explicit" && !destination?.deleted,
        }, { owner: task.id });
        if (!current()) return;
      }
      publishSession(target, destination, true);
      if (!current()) return;
      store.update((draft) => delete draft.pendingSelection);
      if (!current()) return;
      makeOpenEligible(attempt.open);
      if (!current()) return;
      pendingRoute = undefined;
      if (cause === "explicit" && !deleted) {
        explicitlyAdmitted = sessionKey(target.sidecarId, target.sessionID);
      }
      replayDeferredView();
      if (
        cause === "explicit" && retention && !retention.requested && !deleted &&
        !task?.closed &&
        (witness === null && membership?.kind === "unassigned" ||
          !!witness && task?.id === witness.id)
      ) {
        retention.requested = true;
        void setOpened(target, true, witness ?? undefined).catch(fail);
      }
      attempt.completion.resolve(true);
    })().catch((error) => {
      if (!current()) return;
      retire();
      fail(error);
    });
  }
  const navigate = (
    input: Selection,
    mode?: "push" | "replace",
    explicit = false,
    captureOpen?: (open: SessionOpen) => void,
  ): boolean => {
    const selection = actions.family(input), previous = session.state.selection;
    const hash = hashFor(selection);
    const at = revision;
    const wasSettings = store.state.settings;
    routeCause = explicit ? "explicit" : "default";
    routeOpen = captureOpen ? { hash, capture: captureOpen } : undefined;
    let accepted: boolean;
    try {
      accepted = navigation.open(hash, mode);
    } finally {
      routeCause = "default";
      routeOpen = undefined;
    }
    if (!accepted) return false;
    closeSettings();
    if (
      shouldSkipRedundantExplicitRevisit({
        explicit,
        at,
        revision,
        wasSettings,
        pendingRoute: !!pendingRoute,
        failedRoute: !!failedRoute,
        pendingOpen: !!pendingOpen,
        selection,
        pane: pane().session,
        committedPane,
        currentSelection: currentSelection(),
        explicitlyAdmitted,
        opened: () =>
          resources.inbox(selection.sidecarId).openedMarks().has(
            selection.sessionID,
          ),
      })
    ) {
      if (captureOpen) {
        const completion = Promise.withResolvers<SessionOpenResult>();
        completion.resolve(true);
        captureOpen({
          target: selection,
          result: true,
          publications: [],
          completion,
        });
      }
    } else if (explicit && at === revision) {
      // A restore or history move may have shown a session without opening it.
      // Join through the pane commit, even if the destination lookup ended.
      const open = pendingOpen ?? pendingRoute?.open;
      if (open && hashFor(open.target) === hash) {
        captureOpen?.(open);
      } else {
        advanceIntent();
        clearError();
        store.update((draft) => {
          draft.pendingSelection = selection;
        });
        void admitSessionRoute(
          selection,
          "explicit",
          capturedDestination,
          captureOpen,
        );
      }
    }
    requestRevisit(previous, selection);
    return true;
  };
  function requestRevisit(previous: Selection | undefined, target: Selection) {
    if (
      previous?.sidecarId === target.sidecarId &&
      previous.sessionID === target.sessionID && !session.state.loading
    ) {
      store.update((draft) => draft.revisit++);
    }
  }
  // Previews still expose the destination lookup, not the explicit Open receipt.
  const selectSession = async (target: Selection): Promise<boolean> => {
    if (!navigate(target)) return false;
    const attempt = pendingRoute;
    if (
      attempt?.at === revision &&
      sameSessionIdentity(attempt.target, target)
    ) {
      return await attempt.completion.promise;
    }
    return !store.state.settings && sameSessionIdentity(pane().session, target);
  };
  async function openSession(
    target: Selection,
    published?: () => void,
  ): Promise<SessionOpenResult> {
    let opening: SessionOpen | undefined;
    function capture(open: SessionOpen) {
      opening = open;
      if (!published) return;
      if (open.result === true) published();
      else if (open.result === undefined) open.publications.push(published);
    }
    if (!navigate(target, undefined, true, capture) || !opening) return false;
    return await opening.completion.promise;
  }
  function resolveTask(
    attempt: NonNullable<typeof pendingTask>,
    published?: () => void,
  ): void {
    const { project: target, id, preferred, at } = attempt;
    const { sidecarId } = target;
    if (!resources.connected(sidecarId) || revision !== at) return;
    const connection = resources.server(sidecarId)?.connectionVersion ?? 0;
    if (attempt.connection === connection) return;
    attempt.connection = connection;
    if (store.state.destinationLoad) {
      resumeDestination(published);
    }
    const current = () =>
      pendingTask === attempt && revision === at &&
      resources.connected(sidecarId) &&
      (resources.server(sidecarId)?.connectionVersion ?? 0) === connection;
    function unavailable() {
      retireTaskPreview(attempt);
      failDestination(findTask(target, id)?.name ?? "Task");
    }
    void resources.sidecars.connection(sidecarId).rpc.call("tasks.select", {
      id,
      preferred,
    }).then((value) => {
      if (!current()) return;
      if (!value) {
        unavailable();
      } else if (value.sessionID && value.destination) {
        const selected = { sidecarId, sessionID: value.sessionID };
        const replay = deferredView;
        capturedDestination = value.destination;
        try {
          navigate(selected, "replace");
        } finally {
          capturedDestination = undefined;
        }
        if (replay && sameSessionIdentity(replay.selected, selected)) {
          if (pendingRoute) deferredView = replay;
          else api.observeView(replay);
        }
      } else {
        retireTaskPreview(attempt);
        pendingTask = undefined;
        finishDestination();
      }
    }).catch((error) => {
      if (!current()) return;
      unavailable();
      fail(error);
    });
  }
  const draftAttentionFor = (
    target: ProjectSelection,
  ): DraftAttentionDestination | undefined => {
    const sessions = resources.draftSessionsForProject?.(target) ??
      (() => {
        const single = resources.draftSessionForProject?.(target);
        return single ? [single] : undefined;
      })();
    const projectPending: PendingDraftLocation[] = [];
    const sidecarPendingIDs = new Set<string>();
    for (const pending of creations.values()) {
      if (pending.row.target.sidecarId !== target.sidecarId) continue;
      sidecarPendingIDs.add(pending.row.id);
      if (presentation(pending.row.target).directory !== target.directory) {
        continue;
      }
      const draftKey = sessionKey(
        pending.row.target.sidecarId,
        pending.row.id,
      );
      if (!draftHasUnsentContent(o.drafts.current(draftKey))) continue;
      projectPending.push({
        id: pending.row.id,
        sidecarId: pending.row.target.sidecarId,
        directory: pending.row.target.directory,
        kind: pending.row.target.kind,
        taskID: pending.row.target.kind === "task"
          ? pending.row.target.taskID
          : undefined,
        phase: pending.row.phase,
      });
    }
    for (const item of resources.draftPendingForProject?.(target) ?? []) {
      sidecarPendingIDs.add(item.id);
      if (!projectPending.some((existing) => existing.id === item.id)) {
        projectPending.push(item);
      }
    }
    return resolveDraftAttentionDestination(
      sessions,
      projectPending,
      sidecarPendingIDs,
    );
  };
  const resolveProject = (
    input?: ProjectSelection,
    attention?: boolean,
    published?: () => void,
  ): void => {
    if (input) {
      projectIntent = { at: revision, target: { ...input }, attention };
    }
    const value = projectIntent?.at === revision
      ? projectIntent.target
      : pendingProject();
    const target = value &&
      { sidecarId: value.sidecarId, directory: value.directory };
    if (!target || (!input && store.state.settings)) return;
    const explicitAttention = projectIntent?.attention;
    if (!locationsReady || !resources.connected(target.sidecarId)) {
      if (!previewCachedProjectRoute(target, explicitAttention)) {
        loadDestination(
          resources.checkoutLabel(target.sidecarId, target.directory),
          target.directory,
        );
      }
      return;
    }
    const connection = resources.server(target.sidecarId)?.connectionVersion ??
      0;
    if (
      resolution?.at === revision &&
      (resolution.outcome !== "failed" ||
        resolution.connection === connection)
    ) return;
    const attempt: NonNullable<typeof resolution> = {
      at: revision,
      connection,
      outcome: "pending",
      ...(preConnectProjectPreview?.at === revision
        ? { previewed: preConnectProjectPreview.selection }
        : {}),
    };
    preConnectProjectPreview = undefined;
    resolution = attempt;
    if (store.state.destinationLoad) {
      resumeDestination(published);
    }
    if (pendingProject()) {
      store.update((draft) => {
        draft.projectSelection = projectSelectionTransition(
          draft.projectSelection,
          { type: "lookup" },
        );
      });
    }
    const current = () => revision === attempt.at && resolution === attempt;
    const sameConnection = () =>
      resources.connected(target.sidecarId) &&
      (resources.server(target.sidecarId)?.connectionVersion ?? 0) ===
        connection;
    let previewed = !!attempt.previewed;
    const initialDraft = explicitAttention
      ? draftAttentionFor(target)
      : undefined;
    const preferred = explicitAttention
      ? (initialDraft?.kind === "session"
        ? initialDraft.sessionID
        : undefined) ?? lastLocation(target)?.sessionID
      : lastLocation(target)?.sessionID;
    if (preferred && !explicitAttention) {
      const remembered = attempt.remembered = {
        sidecarId: target.sidecarId,
        sessionID: preferred,
      };
      store.update((draft) => draft.pendingSelection = remembered);
      if (previewRemembered(remembered)) {
        attempt.previewed = actions.family(remembered);
        previewed = true;
      }
    }
    if (!explicitAttention && !previewed) {
      const cached = resources.cachedProjectPreview?.(target, preferred);
      if (cached) {
        const previewSelection = actions.family(cached.selection);
        attempt.previewed = previewSelection;
        store.update((draft) => draft.pendingSelection = previewSelection);
        publishSession(
          previewSelection,
          previewPlace(previewSelection, cached.destination),
          false,
        );
        previewed = true;
      }
    }
    if (previewed) {
      finishDestination();
    } else {
      loadDestination(
        resources.checkoutLabel(target.sidecarId, target.directory),
        target.directory,
      );
    }
    void resources.projectSession(
      target,
      preferred,
      explicitAttention,
      true,
    ).then(
      ({ destination: id, remembered, taskDestination }) => {
        if (current() && !sameConnection()) {
          attempt.outcome = "failed";
          resolveProject();
          return;
        }
        if (current()) {
          const action = rememberedProjectAction(remembered);
          clearError();
          if (action.kind === "retain") {
            attempt.outcome = "failed";
            if (attempt.previewed) {
              openSelection();
              taskNavigation.accept({ ...target, kind: "project" });
              project(target);
            }
            failDestination(
              resources.checkoutLabel(target.sidecarId, target.directory),
              target.directory,
            );
            return;
          }
          attempt.outcome = "complete";
          store.update((draft) => delete draft.pendingSelection);
          finishDestination();
          const draftFallback = !id && explicitAttention
            ? draftAttentionFor(target)
            : undefined;
          const resolvedID = id ??
            (draftFallback?.kind === "session"
              ? draftFallback.sessionID
              : undefined);
          const pendingDraft = !resolvedID &&
              draftFallback?.kind === "pending-draft"
            ? findDraftByID(draftFallback.draftID)
            : undefined;
          if (resolvedID) {
            const replay = deferredView;
            const pending = pendingProject();
            const mode = pending && projectHash(pending) === projectHash(target)
              ? "replace"
              : "push";
            capturedDestination = id ? taskDestination : undefined;
            try {
              navigate(
                { sidecarId: target.sidecarId, sessionID: resolvedID },
                mode,
              );
            } finally {
              capturedDestination = undefined;
            }
            if (
              replay?.selected &&
              sameSessionIdentity(replay.selected, {
                sidecarId: target.sidecarId,
                sessionID: resolvedID,
              })
            ) {
              if (pendingRoute) deferredView = replay;
              else api.observeView(replay);
            }
          } else if (pendingDraft && pendingDraft.row.phase === "draft") {
            deferredView = undefined;
            const pending = pendingProject();
            const mode = pending && projectHash(pending) === projectHash(target)
              ? "replace"
              : "push";
            navigation.open(
              draftHash(
                presentation(pendingDraft.row.target),
                pendingDraft.row.id,
              ),
              mode,
              { draft: true },
            );
            closeSettings();
          } else {
            deferredView = undefined;
            if (attempt.remembered || attempt.previewed) {
              openSelection();
              taskNavigation.accept({ ...target, kind: "project" });
              project(target);
            }
            store.update((draft) => {
              if (pendingProject()) {
                draft.projectSelection = projectSelectionTransition(
                  draft.projectSelection,
                  { type: "resolved", current: true },
                );
              }
            });
            if (action.kind === "fallback") {
              remember(target);
            }
          }
        }
      },
    ).catch((error) => {
      attempt.outcome = "failed";
      if (current()) {
        if (!sameConnection()) {
          resolveProject();
          return;
        }
        if (pendingProject()) {
          store.update((draft) => {
            draft.projectSelection = projectSelectionTransition(
              draft.projectSelection,
              { type: "rejected", current: true },
            );
          });
        }
        if (attempt.previewed) {
          openSelection();
          taskNavigation.accept({ ...target, kind: "project" });
          project(target);
        }
        failDestination(
          resources.checkoutLabel(target.sidecarId, target.directory),
          target.directory,
        );
        fail(error);
      }
    });
  };
  // Home/close are explicit project-page intents, not default-selection intents.
  const projectPage = (
    target: ProjectSelection,
    mode?: "push" | "replace",
  ): boolean => navigation.open(projectHash(target), mode, { page: true });
  const openProject = (target: ProjectSelection, attention?: boolean): void => {
    target = presentation(target);
    const at = revision;
    const current = currentProject;
    const replace = !attention && currentSelection() &&
      current?.sidecarId === target.sidecarId &&
      current.directory === target.directory;
    attentionIntent = attention;
    try {
      if (
        navigation.open(projectHash(target), replace ? "replace" : undefined) &&
        revision === at
      ) {
        advanceIntent();
        closeSettings();
        openSelection();
        resolveProject(target, attention);
      }
    } finally {
      attentionIntent = undefined;
    }
  };
  function completeCreation(
    target: CreateSessionIntent,
    result: import("@otk/protocol").RpcResult<"tasks.createSession">,
    at: number,
    recovery?: DeletedRecovery,
  ): void {
    if (result.task.closed) {
      if (recovery) throw new Error("The new session's task closed.");
      return;
    }
    const { sidecarId } = target, { session: created } = result;
    const key = sessionKey(sidecarId, created.id);
    if (recovery) {
      const { source, signal } = recovery;
      const prompts = o.drafts.prompts;
      // Discard or a newer transition may have released this exact offer.
      if (
        signal.aborted || !resources.server(sidecarId) ||
        prompts?.get(source.messageID) !== source
      ) return;
      if (
        draftHasInput(o.drafts.current(key)) ||
        !prompts.recoverDeleted(source, key)
      ) throw new Error("The new session's draft is no longer empty.");
    }
    if (at === revision) {
      session.created(sidecarId, created);
      navigate({ sidecarId, sessionID: created.id }, undefined, true);
    }
  }
  const dispatchCreate = async (
    target: CreateSessionIntent,
    recovery?: DeletedRecovery,
  ): Promise<void> => {
    const key = pendingCreationKey(target);
    if (creations.has(key)) {
      if (recovery) {
        throw new Error("A new session is already opening in this project.");
      }
      return;
    }
    const { sidecarId, directory } = target;
    if (!resources.connected(sidecarId)) {
      if (recovery) throw new Error("Reconnect to the server and try again.");
      return;
    }
    const rpc = resources.sidecars.connection(sidecarId).rpc;
    const taskID = target.kind === "task" ? target.taskID : undefined;
    const intent = advanceIntent();
    const execution = resources.projectExecutionTarget(target);
    const profile = resources.programs(sidecarId).profile(
      execution?.targetProfile,
    );
    if (
      target.instance === undefined &&
      execution?.desired.mode === "container" &&
      profile?.status !== "running"
    ) {
      const pending: PendingCreation = {
        row: {
          id: randomID(),
          target,
          label: instanceLabel({
            id: profile?.instance ?? "",
            kind: "opencode-in-docker",
          }, profile),
          profile: profile?.key,
          phase: "pending",
        },
        waitFor: execution.desired,
        at: intent,
        recovery,
      };
      creations.set(key, pending);
      await runWaiting(pending, !recovery);
      return;
    }
    try {
      const result = await rpc.call(
        "tasks.createSession",
        {
          ...(taskID ? { taskID } : { directory }),
          ...(target.instance ? { instance: target.instance } : {}),
        },
        {
          owner: taskID ?? directory,
          signal: recovery?.signal,
          presentation: recovery ? "feature-owned" : undefined,
        },
      );
      completeCreation(target, result, intent, recovery);
    } catch (error) {
      if (recovery) throw error;
      if (o.reportOperation) {
        o.reportOperation(operationFailure(error, {
          facts: {
            actionLabel: "Creating session",
            target: { sidecarId, directory },
          },
          taskID,
        }));
      } else if (intent === revision) fail(error);
    }
  };
  async function recoverDeletedPrompt(
    target: Selection,
    source: LocalPromptRecord,
  ) {
    const selected = session.state.selection;
    const project = store.state.project;
    if (
      store.state.recoveringPrompt ||
      selected?.sidecarId !== target.sidecarId ||
      selected.sessionID !== target.sessionID ||
      project?.sidecarId !== target.sidecarId ||
      !session.state.deleted ||
      source.session !== sessionKey(target.sidecarId, target.sessionID) ||
      !o.drafts.deletedPrompts(source.session).includes(source)
    ) return;
    const controller = recoveryController = new AbortController();
    store.update((state) => {
      state.recoveringPrompt = source.messageID;
    });
    try {
      await dispatchCreate({ ...project, kind: "project" }, {
        source,
        signal: controller.signal,
      });
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (o.reportOperation) {
        o.reportOperation(operationFailure(cause, {
          facts: {
            actionLabel: "Recovering draft in a new session",
            target: { ...target, directory: project.directory },
          },
        }));
      } else fail(cause);
    } finally {
      finishDeletedRecovery(controller);
    }
  }
  function finishDeletedRecovery(controller: AbortController) {
    if (recoveryController !== controller) return;
    recoveryController = undefined;
    store.update((state) => {
      delete state.recoveringPrompt;
    });
  }
  function cancelDeletedRecovery() {
    const controller = recoveryController;
    if (!controller) return;
    // Detach the view immediately. An admitted create can settle later but
    // the aborted attempt can no longer move the prompt or change the route.
    finishDeletedRecovery(controller);
    controller.abort();
  }
  const activeCreation = (
    row: WaitingIdentity | undefined = taskNavigation.current().pending,
  ) => {
    if (!row) return;
    const pending = creations.get(pendingCreationKey(row.target));
    return pending?.row.id === row.id ? pending : undefined;
  };
  const cancelCreation = (pending: PendingCreation) => {
    const { target } = pending.row;
    creations.delete(pendingCreationKey(target));
    pending.controller?.abort();
    pending.dismiss?.();
    if (!pending.recovery) taskNavigation.waiting(target);
  };
  const pendingLocation = (
    identity?: PendingCreationTarget,
  ) => {
    const pending = identity && creations.get(identity.creationKey);
    const row = pending?.row;
    if (
      !identity || !pending || !row ||
      row.id !== identity.pendingID ||
      row.target.sidecarId !== identity.sidecarId ||
      !resources.server(identity.sidecarId)
    ) return;
    const target = row.target;
    if (target.kind === "project" || target.kind === "new-task") {
      return { pending, target };
    }
    const task = findTask(target, target.taskID);
    if (task && !task.closed) {
      return { pending, target: { ...target, directory: task.directory } };
    }
  };
  const openPendingCreation = (identity: PendingCreationTarget): boolean => {
    const location = pendingLocation(identity);
    if (!location) return false;
    const { pending, target } = location;
    const follow = taskNavigation.follow();
    if (
      !follow || follow.kind === "discovered" ||
      pendingCreationKey(follow) !== identity.creationKey
    ) {
      if (pending.row.phase === "draft") {
        navigation.open(
          draftHash(presentation(target), pending.row.id),
          undefined,
          { draft: true },
        );
        closeSettings();
        return true;
      }
      if (!projectPage(presentation(target))) return false;
      taskNavigation.accept(
        target.kind === "task"
          ? {
            sidecarId: target.sidecarId,
            directory: target.directory,
            kind: "task",
            taskID: target.taskID,
          }
          : {
            sidecarId: target.sidecarId,
            directory: target.directory,
            kind: "project",
          },
      );
    }
    // The exact record and its destination are already admitted. The task
    // projection can be temporarily empty while the project outlet rebinds.
    pending.at = advanceIntent(true);
    taskNavigation.selectWaiting(identity.pendingID);
    closeSettings();
    return true;
  };
  function openDraft(
    intent: CreateSessionIntent,
    options?: { slot?: string; mode?: "push" | "replace" },
  ): PendingTaskMember {
    const normalized: CreateSessionIntent = {
      ...intent,
      directory: presentation(intent).directory,
    };
    const key = pendingCreationKey(normalized);
    const existing = creations.get(key);
    if (existing) {
      navigation.open(
        draftHash(normalized, existing.row.id),
        options?.mode,
        { draft: true },
      );
      closeSettings();
      return existing.row;
    }
    const draftID = normalized.kind === "new-task"
      ? normalized.draftID
      : randomID();
    const execution = resources.projectExecutionTarget(normalized);
    const profile = resources.programs(normalized.sidecarId).profile(
      execution?.targetProfile,
    );
    const row: PendingTaskMember = {
      id: draftID,
      target: normalized,
      label: normalized.kind === "new-task"
        ? normalized.name
        : profile?.label ?? "New session",
      profile: profile?.key,
      phase: "draft",
      ...(normalized.kind === "new-task" ? { name: normalized.name } : {}),
      ...(options?.slot ?? normalized.slot
        ? { slot: options?.slot ?? normalized.slot }
        : {}),
      correlationKey: draftID,
    };
    const pending: PendingCreation = {
      row,
      ...(execution?.desired.mode === "container"
        ? { waitFor: execution.desired }
        : {}),
      at: revision,
    };
    creations.set(key, pending);
    taskNavigation.waiting(normalized, row, true);
    if (row.slot) {
      const draftKey = sessionKey(normalized.sidecarId, draftID);
      o.drafts.writer(draftKey)((current) => ({ ...current, slot: row.slot }));
    }
    navigation.open(draftHash(normalized, draftID), options?.mode, {
      draft: true,
    });
    closeSettings();
    return row;
  }

  function renameDraft(draftID: string, name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const pending = findDraftByID(draftID);
    if (!pending || pending.row.phase !== "draft") return false;
    if (pending.row.target.kind === "new-task") {
      pending.row = {
        ...pending.row,
        name: trimmed,
        label: trimmed,
        target: { ...pending.row.target, name: trimmed },
      };
    } else {
      pending.row = { ...pending.row, name: trimmed, label: trimmed };
    }
    taskNavigation.waiting(pending.row.target, pending.row);
    return true;
  }

  function setDraftPermissionAuto(draftID: string, choice: boolean | null) {
    const pending = findDraftByID(draftID);
    if (!pending || pending.row.phase !== "draft") return;
    pending.row = { ...pending.row, permissionAuto: choice ?? undefined };
    taskNavigation.waiting(pending.row.target, pending.row);
  }

  async function discardDraft(draftID: string): Promise<boolean> {
    const pending = findDraftByID(draftID);
    if (!pending) return false;
    const { target } = pending.row;
    const draftKey = sessionKey(target.sidecarId, draftID);
    const discard = await guard.release({
      draft: "dropped",
      keys: () => [draftKey],
    });
    if (discard === false) return false;
    if (!discard.current()) return false;
    const key = pendingCreationKey(target);
    creations.delete(key);
    pending.controller?.abort();
    pending.dismiss?.();
    taskNavigation.waiting(target);
    discard.discard();
    const currentHash = navigation.current()?.hash ?? "";
    if (draftRoute(currentHash)?.draftID === draftID) {
      projectPage(presentation(target), "replace");
    }
    return true;
  }

  async function sendDraft(
    draftID: string,
    deliver?: (selection: Selection, draft: Draft) => Promise<void>,
    capabilities?: DraftOfferCapabilities,
  ): Promise<Selection | undefined> {
    const pending = findDraftByID(draftID);
    if (!pending) return undefined;
    // Double-Send gate: only one `creating` transition per draft.
    if (pending.row.phase === "creating" || pending.row.phase === "waiting") {
      return undefined;
    }
    const { target } = pending.row;
    const key = pendingCreationKey(target);
    const { sidecarId, directory } = target;
    const draftKey = sessionKey(sidecarId, draftID);
    const draft = o.drafts.current(draftKey);
    if (capabilities) {
      const issues = draftOfferIssues(draft, capabilities);
      if (issues.length) {
        pending.row = { ...pending.row, reason: issues[0] };
        taskNavigation.waiting(target, pending.row);
        return undefined;
      }
    }
    if (target.kind === "task") {
      const currentTask = findTask(target, target.taskID);
      if (!currentTask || currentTask.closed) {
        pending.row = {
          ...pending.row,
          phase: "failed",
          reason: "The task is closed.",
        };
        taskNavigation.waiting(target, pending.row);
        return undefined;
      }
    }
    if (!resources.connected(sidecarId)) {
      pending.row = {
        ...pending.row,
        phase: "failed",
        reason: "Reconnect to the server and try again.",
      };
      taskNavigation.waiting(target, pending.row);
      return undefined;
    }
    const execution = resources.projectExecutionTarget(target);
    const profile = resources.programs(sidecarId).profile(
      execution?.targetProfile,
    );
    const roster = resources.sidecars.state.list.find(
      (server) => server.id === sidecarId,
    )?.roster;
    const connectedInstances =
      roster?.instances.filter((item) => item.status === "connected") ?? [];
    const slotOf = (item: import("@otk/protocol").HarnessInstance) =>
      item.adapterKind ?? item.kind;
    const hostSlots = connectedInstances
      .filter((item) => !item.container && !item.profileID && !item.place)
      .map(slotOf);
    const containerSlots = profile?.status === "running"
      ? placeDraftInstances(profile.instance, roster?.instances ?? []).map(
        slotOf,
      )
      : undefined;
    const slot = draft.slot ?? pending.row.slot;
    const built = buildDraftCreateParams({
      target,
      slot,
      correlationKey: pending.row.correlationKey ?? draftID,
      permissionAuto: pending.row.permissionAuto,
      execution: execution
        ? { desired: execution.desired, running: profile?.status === "running" }
        : undefined,
      hostSlots: hostSlots.length ? hostSlots : undefined,
      containerSlots,
    });
    if (!built.ok) {
      o.reportOperation?.(
        operationNotice("warning", "Prompt not sent", {
          facts: {
            actionLabel: "Sending prompt",
            target: { sidecarId, directory, label: "New session" },
            reason: built.reason,
          },
        }),
      );
      return undefined;
    }
    const at = revision;
    const messageID = o.drafts.prompts?.draft(draftKey)?.messageID;
    const controller = pending.controller = new AbortController();
    pending.lastSend = { deliver, capabilities };
    pending.dismiss?.();
    const containerLabel = profile
      ? profile.label && profile.templateLabel
        ? `${profile.label}: ${profile.templateLabel}`
        : profile.label || profile.templateLabel || pending.row.label
      : pending.row.label;
    pending.row = {
      ...pending.row,
      ...(built.waitForContainer
        ? { label: containerLabel, profile: profile?.key }
        : {}),
      phase: built.waitForContainer ? "waiting" : "creating",
      reason: undefined,
      ...(slot ? { slot } : {}),
      ...(messageID ? { messageID } : {}),
    };
    if (built.waitForContainer && execution?.desired.mode === "container") {
      pending.waitFor = execution.desired;
    }
    taskNavigation.waiting(target, pending.row);
    const taskID = target.kind === "task" ? target.taskID : undefined;
    const rpc = resources.sidecars.connection(sidecarId).rpc;
    try {
      const result = await rpc.call(
        "tasks.createSession",
        built.params,
        {
          owner: taskID ?? directory,
          signal: controller.signal,
          presentation: "feature-owned",
        },
      );
      if (creations.get(key) !== pending || controller.signal.aborted) {
        return undefined;
      }
      if (result.task.closed) {
        pending.row = {
          ...pending.row,
          phase: "failed",
          reason: "The task closed before creation.",
        };
        taskNavigation.waiting(target, pending.row);
        return undefined;
      }
      const created = result.session;
      if (result.approval) {
        resources.approvals(sidecarId).adoptCreatedPolicy(
          created.id,
          result.approval,
        );
      }
      const selection: Selection = { sidecarId, sessionID: created.id };
      const targetSessionKey = sessionKey(sidecarId, created.id);
      o.drafts.rehome?.(draftKey, targetSessionKey);
      adoptedScopeKeys.set(targetSessionKey, draftKey);
      draftRedirects.set(draftID, selection);
      creations.delete(key);
      taskNavigation.waiting(target);
      session.created(sidecarId, created);
      if (at === revision) {
        navigate(selection, "replace", true);
      }
      if (deliver) {
        await deliver(selection, o.drafts.current(targetSessionKey));
      }
      return selection;
    } catch (cause) {
      if (creations.get(key) !== pending || controller.signal.aborted) {
        return undefined;
      }
      const unknownOutcome = cause instanceof RequestFailure &&
        (cause.failure.facts?.outcome === "unknown" ||
          cause.failure.code === "native.unknown");
      if (unknownOutcome) {
        // Contract A12 row 1: hold with explicit status, disable Send, never auto-retry.
        pending.row = {
          ...pending.row,
          phase: "creating",
          reason: "Checking whether the session was created",
        };
        taskNavigation.waiting(target, pending.row);
        return undefined;
      }
      const failure = failureValue(cause);
      const reason = (cause instanceof RequestFailure
        ? cause.failure.facts?.reason
        : failure
        ? failure.text
        : undefined) ??
        (built.waitForContainer
          ? "The container is unavailable."
          : "Couldn't create the session.");
      pending.row = { ...pending.row, phase: "failed", reason };
      taskNavigation.waiting(target, pending.row);
      if (built.waitForContainer) {
        pending.dismiss = o.reportOperation?.(
          operationNotice(
            "error",
            `Couldn't start the ${pending.row.label} container`,
            {
              cause,
              facts: {
                actionLabel: "Creating session",
                target: { sidecarId, directory, label: "New session" },
                reason:
                  `${reason} Nothing ran on the host; the new session waits for Retry.`,
              },
              taskID,
              pendingCreation: {
                sidecarId,
                creationKey: key,
                pendingID: pending.row.id,
              },
            },
          ),
        );
      } else if (o.reportOperation) {
        pending.dismiss = o.reportOperation(operationFailure(cause, {
          facts: {
            actionLabel: "Creating session",
            target: { sidecarId, directory },
          },
          taskID,
        }));
      } else if (at === revision) {
        fail(cause);
      }
      return undefined;
    }
  }

  type SavedDraftEntry = {
    row: PendingTaskMember;
    waitFor?: PendingCreation["waitFor"];
  };
  const draftReload: ReloadOwner = {
    snapshot() {
      const items: SavedDraftEntry[] = [];
      for (const pending of creations.values()) {
        if (
          pending.row.phase === "draft" || pending.row.phase === "creating" ||
          pending.row.phase === "waiting" || pending.row.phase === "failed"
        ) {
          items.push({
            row: pending.row,
            ...(pending.waitFor ? { waitFor: pending.waitFor } : {}),
          });
        }
      }
      return {
        drafts: items,
        redirects: [...draftRedirects.entries()],
      };
    },
    restore(value) {
      const saved = value as {
        drafts?: SavedDraftEntry[];
        redirects?: [string, Selection][];
      };
      if (!saved || typeof saved !== "object") {
        throw new Error("Invalid draft sessions checkpoint");
      }
      const ownedDraftKeys = new Set<string>();
      for (const [id, selection] of saved.redirects ?? []) {
        if (
          typeof id === "string" && selection?.sidecarId && selection?.sessionID
        ) {
          draftRedirects.set(id, selection);
        }
      }
      for (const item of saved.drafts ?? []) {
        if (!item?.row?.id || !item.row.target) continue;
        const key = pendingCreationKey(item.row.target);
        const draftKey = sessionKey(item.row.target.sidecarId, item.row.id);
        ownedDraftKeys.add(draftKey);
        const pending: PendingCreation = {
          row: item.row,
          waitFor: item.waitFor,
          at: revision,
        };
        creations.set(key, pending);
        taskNavigation.waiting(item.row.target, item.row, false);
      }
      // On restore, park any ownerless draft-session PromptRecords in orphan
      // recovery so bytes are never leaked.
      const prompts = o.drafts.prompts;
      if (prompts) {
        for (const row of prompts.snapshot()) {
          if (row.phase !== "draft" || row.orphanSource) continue;
          const sep = row.session.indexOf("/");
          const id = sep >= 0 ? row.session.slice(sep + 1) : row.session;
          // Draft IDs are UUIDs (not native session IDs with `prefix-` codes).
          if (
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
              .test(id) &&
            !ownedDraftKeys.has(row.session)
          ) {
            prompts.parkOrphan(row, "Unsent draft session");
          }
        }
      }
    },
  };

  async function runWaiting(pending: PendingCreation, select = false) {
    const target = pending.row.target;
    const key = pendingCreationKey(target);
    const { sidecarId, directory } = target;
    const taskID = target.kind === "task" ? target.taskID : undefined;
    pending.dismiss?.();
    pending.row = { ...pending.row, phase: "pending", reason: undefined };
    const controller = pending.controller = new AbortController();
    const recovery = pending.recovery;
    const cancel = () => cancelCreation(pending);
    recovery?.signal.addEventListener("abort", cancel, { once: true });
    const currentRequest = () =>
      creations.get(key) === pending &&
      !controller.signal.aborted;
    // A recovery's only editable destination is the real session composer.
    // While starting, its source and Cancel stay in the Deleted session panel.
    if (!recovery) taskNavigation.waiting(target, pending.row, select);
    try {
      const result = await resources.sidecars.connection(
        sidecarId,
      ).rpc.call(
        "tasks.createSession",
        { ...(taskID ? { taskID } : { directory }), waitFor: pending.waitFor },
        {
          owner: taskID ?? directory,
          signal: controller.signal,
          presentation: "feature-owned",
        },
      );
      if (!currentRequest()) return;
      if (!recovery) {
        pending.row = { ...pending.row, phase: "ready" };
        taskNavigation.waiting(target, pending.row);
        await readyRowPause(clientEnvironment);
        if (!currentRequest()) return;
        const draftKey = sessionKey(sidecarId, pending.row.id);
        const draft = o.drafts.current(draftKey);
        if (draftHasInput(draft)) {
          o.drafts.writer(sessionKey(sidecarId, result.session.id))(draft);
          o.drafts.drop(draftKey);
        }
      }
      creations.delete(key);
      if (!recovery) taskNavigation.waiting(target);
      completeCreation(target, result, pending.at, recovery);
    } catch (cause) {
      if (recovery) {
        if (controller.signal.aborted) return;
        if (currentRequest()) cancelCreation(pending);
        throw cause;
      }
      if (!currentRequest()) return;
      const failure = failureValue(cause);
      const reason = (cause instanceof RequestFailure
        ? cause.failure.facts?.reason
        : failure
        ? failure.text
        : undefined) ?? "The container is unavailable.";
      pending.row = { ...pending.row, phase: "failed", reason };
      taskNavigation.waiting(target, pending.row);
      pending.dismiss = o.reportOperation?.(
        operationNotice(
          "error",
          `Couldn't start the ${pending.row.label} container`,
          {
            cause,
            facts: {
              actionLabel: "Creating session",
              target: { sidecarId, directory, label: "New session" },
              reason:
                `${reason} Nothing ran on the host; the new session waits for Retry.`,
            },
            taskID,
            pendingCreation: {
              sidecarId,
              creationKey: key,
              pendingID: pending.row.id,
            },
          },
        ),
      );
    } finally {
      recovery?.signal.removeEventListener("abort", cancel);
    }
  }
  const creationTarget = (
    input?: ProjectSelection,
  ): ProjectSelection | Selection | undefined =>
    input ?? session.state.selection ?? store.state.project;
  const releaseFeedback = (
    ...outcome:
      | [cancelled: "cancelled"]
      | [
        title: string,
        reason: string,
        target?: Selection | { sidecarId: string },
      ]
  ): false => {
    // A decision already made in the confirmation dialog is not a refusal.
    if (outcome.length === 1) return false;
    const [title, reason, target] = outcome;
    if (o.reportOperation) {
      o.reportOperation(operationNotice("error", title, {
        facts: { target, reason },
      }));
    } else {
      store.update((draft) => {
        draft.error = errorFeedback(reason) ?? "";
      });
    }
    return false;
  };
  const changedRelease = "The view changed. Try again from the current view.";
  const changedDrafts =
    "The unsent input or affected sessions changed. Review them and try again.";

  function forkReplyAt(target: Selection, through: ForkReplyBoundary) {
    if (!through.messageID || !through.lastID) return;
    const reply = session.transcripts.get(target)?.projection.entry(
      through.messageID,
    );
    const message = reply?.message;
    if (
      reply?.lastID !== through.lastID || message?.role !== "assistant" ||
      !isAssistantTerminal(message)
    ) return;
    const at = message.outcomeTime?.state === "known"
      ? message.outcomeTime.at
      : message.time.completed ?? message.time.created;
    if (Number.isFinite(new Date(at).getTime())) return at;
  }

  function forkView() {
    const selected = session.state.selection;
    return selected && hashFor(selected);
  }

  async function confirmFork(
    { sidecarId, sessionID }: Selection,
    through?: ForkReplyBoundary,
  ) {
    const target = { sidecarId, sessionID };
    const cancel = (reason: string) => {
      releaseFeedback("Session not forked", reason, target);
    };
    const at = revision;
    const view = forkView();
    const connection = resources.connectionKey(sidecarId);
    const source = resources.entry(sidecarId, sessionID);
    if (!source) return cancel("The source session is no longer available.");
    if (source.deleted) return cancel("The source session was deleted.");
    const { title, owner, directory, timeCreated, timeUpdated } = source;
    // Only an omitted boundary means whole-session. A stale or malformed reply
    // target must not turn into an unbounded fork.
    const boundary = through === undefined ? undefined : { ...through };
    const replyAt = boundary && forkReplyAt(target, boundary);
    if (boundary && replyAt === undefined) {
      return cancel("The reply boundary is no longer available.");
    }
    const branch = replyAt === undefined
      ? "using the whole session"
      : `through the reply at ${o.forkReplyTime(replyAt)}`;
    if (
      !await o.confirm(`Create a fork of "${title}" ${branch}.`, {
        title: "Fork session?",
        action: "Fork",
      })
    ) return;

    const current = resources.entry(sidecarId, sessionID);
    if (!current) return cancel("The source session is no longer available.");
    if (current.deleted) return cancel("The source session was deleted.");
    if (at !== revision || view !== forkView()) return cancel(changedRelease);
    if (
      !resources.connected(sidecarId) ||
      connection !== resources.connectionKey(sidecarId)
    ) return cancel("The server connection changed. Try again.");
    if (
      current.title !== title || current.owner !== owner ||
      current.directory !== directory || current.timeCreated !== timeCreated ||
      current.timeUpdated !== timeUpdated ||
      (boundary && forkReplyAt(target, boundary) !== replyAt)
    ) return cancel("The source session changed. Try again.");

    const intent = advanceIntent();
    const created = await actions.fork(target, boundary?.lastID);
    if (intent === revision) {
      navigate({ sidecarId, sessionID: created.id });
    }
  }

  /** Close and native deletion share captured view-release and routing policy.
   * The disposition tells the guard whether the stored draft survives. */
  const releaseSession = async (
    input: Selection | undefined,
    disposition: "kept" | "dropped",
  ): Promise<boolean> => {
    const selected = input ?? session.state.selection;
    const blocked = disposition === "kept"
      ? "Session not closed"
      : "Session not deleted";
    if (!selected) return releaseFeedback(blocked, "No session is open.");
    const target = { ...selected };
    if (!resources.connected(target.sidecarId)) {
      return releaseFeedback(
        blocked,
        "Reconnect to the server and try again.",
        target,
      );
    }
    const intent = revision;
    const entry = resources.entry(target.sidecarId, target.sessionID);
    if (!entry) {
      return releaseFeedback(
        blocked,
        "The session is no longer available.",
        target,
      );
    }
    const membership = entry.hierarchy?.membership;
    const p = presentation({
      sidecarId: target.sidecarId,
      directory: membership?.kind === "assigned"
        ? membership.taskDirectory
        : entry.directory,
    });
    const deleted = () =>
      !!(resources.entry(target.sidecarId, target.sessionID) ?? entry).deleted;
    const states = resources.entities(target.sidecarId);
    if (
      disposition === "kept" && !deleted() && !states.isStale &&
      entityRequiresVisibility(states.get(entityKey("session", entry.id))) &&
      !await o.confirm(
        `Close "${entry.title}"? Its task will stay visible while it has known activity or an unseen finish. The session remains in Sessions and in the agent service.`,
      )
    ) {
      return releaseFeedback("cancelled");
    }
    const affected = () =>
      disposition === "kept"
        ? [target.sessionID]
        : actions.familyEntries(target).map((entry) => entry.id);
    const ids = affected();
    const keys = ids.map((id) => sessionKey(target.sidecarId, id));
    const shown = () =>
      session.state.selection?.sidecarId === target.sidecarId &&
      ids.includes(session.state.selection.sessionID);
    const discard = disposition === "dropped"
      ? await guard.release({
        draft: "dropped",
        keys: () => affected().map((id) => sessionKey(target.sidecarId, id)),
      })
      : undefined;
    if (discard === false) {
      return releaseFeedback("cancelled");
    }
    if (intent !== revision) {
      return releaseFeedback(blocked, changedRelease, target);
    }
    if (!resources.connected(target.sidecarId)) {
      return releaseFeedback(
        blocked,
        "Reconnect to the server and try again.",
        target,
      );
    }
    const model = resources.tabs(p);
    model.update(resources.tabSnapshot(p));
    const taskTab = membership?.kind === "assigned"
      ? model.tabs().find((tab) =>
        tab.kind === "task" && tab.id === membership.taskID
      )
      : undefined;
    const remaining = disposition === "kept"
      ? membership?.kind === "assigned"
        ? model.sessionFor(membership.taskID, ids)
        : undefined
      : taskTab?.sessions.find((id) => !ids.includes(id));
    if (disposition === "dropped") {
      if (!discard?.current()) {
        return releaseFeedback(blocked, changedDrafts, target);
      }
      await actions.remove(target);
      discard.discard();
      if (shown()) guard.clear();
    }
    if (ids.includes(lastLocation(p)?.sessionID ?? "")) remember(p);
    if (intent === revision && shown() && disposition === "kept" && deleted()) {
      guard.keepDeleted();
    }
    let handoff: Promise<boolean> | undefined;
    if (intent === revision && shown()) {
      // View release keeps drafts. Only clear marks from the departing view.
      guard.clear();
      const next = disposition === "kept"
        ? remaining
        : entry.parentID ?? remaining;
      if (next) {
        if (
          !navigate({ sidecarId: target.sidecarId, sessionID: next }, "replace")
        ) {
          return releaseFeedback(blocked, changedRelease, target);
        }
        handoff = pendingRoute?.completion.promise;
      } else if (disposition === "kept" && membership?.kind === "assigned") {
        closingToTaskHome = true;
        try {
          if (
            !navigation.open(projectHash(p), "replace", {
              page: true,
              taskID: membership.taskID,
            })
          ) return releaseFeedback(blocked, changedRelease, target);
        } finally {
          closingToTaskHome = false;
        }
      } else if (!projectPage(p, "replace")) {
        return releaseFeedback(blocked, changedRelease, target);
      }
    }
    composers.update((state) => {
      state.opened = state.opened.filter((key) => !keys.includes(key));
    });
    for (const id of ids) model.close(id);
    // A close changes the local view first. The separate D91 opened flag is
    // durable; its receipt (or failure) must not hold or restore the old view.
    if (disposition === "kept" && !deleted()) await setOpened(target, false);
    await handoff;
    return true;
  };
  const destinationLoad = () => {
    const { destinationLoad: load, project } = store.state;
    const selected = session.state.selection;
    const pending = store.state.pendingSelection;
    if (load && pending && rememberedPending()) {
      if (
        load.phase === "loading" &&
        pending.sidecarId === selected?.sidecarId &&
        pending.sessionID === selected.sessionID
      ) return;
      return load;
    }
    if (
      project && load?.context && load.phase === "loading" &&
      resources.projectContents(project) !== "loading"
    ) return;
    return load;
  };
  function pane(): ReturnType<ShellNavigation["pane"]> {
    if (destinationLoad()) return {};
    const waiting = taskNavigation.selectedWaiting();
    if (waiting) return { waiting };
    if (session.state.selection) return { session: session.state.selection };
    if (store.state.project) return { project: store.state.project };
    return { welcome: true };
  }
  const api: ShellNavigation = {
    taskNavigation,
    canOpenPendingCreation: (target) => !!pendingLocation(target),
    openPendingCreation,
    cancelCreation(waiting) {
      const pending = activeCreation(waiting);
      if (pending) cancelCreation(pending);
    },
    retryCreation(waiting) {
      const pending = activeCreation(waiting);
      if (pending?.row.phase !== "failed") return;
      if (pending.lastSend) {
        void sendDraft(
          pending.row.id,
          pending.lastSend.deliver,
          pending.lastSend.capabilities,
        );
      } else {
        void runWaiting(pending);
      }
    },
    composer,
    composerReload: {
      snapshot: () => [...composers.state.opened],
      restore(value) {
        if (
          !Array.isArray(value) ||
          !value.every((key) => typeof key === "string")
        ) {
          throw new Error("Invalid helper composer checkpoint");
        }
        composers.update((state) => {
          state.opened = value;
        });
      },
    },
    projectLanding() {
      const { project, projectSelection } = store.state;
      const contents = project && projectSelection !== "unavailable"
        ? resources.projectContents(project)
        : "loading";
      return resolveProjectLanding(projectSelection, contents);
    },
    destinationLoad,
    pane,
    observePane,
    state: store.state,
    subscribe: store.subscribe,
    retryDestination(published) {
      if (pendingTask) {
        delete pendingTask.connection;
        resolveTask(pendingTask, published);
      } else if (failedRoute) {
        const { target, cause, retention } = failedRoute;
        failedRoute = undefined;
        clearError();
        resumeDestination(published);
        void admitSessionRoute(target, cause, undefined, undefined, retention);
      } else if (resolution?.outcome === "failed") {
        resolution = undefined;
        resolveProject(undefined, undefined, published);
      }
    },
    navigate: (target) => navigate(target),
    requestOpen: (target) => navigate(target, undefined, true),
    viewSession: (target) => selectSession(target),
    openSessionInTask: openSession,
    async followMembership(target) {
      const current = session.state.selection;
      if (
        current?.sidecarId !== target.sidecarId ||
        current.sessionID !== target.sessionID
      ) {
        return await selectSession(target);
      }
      advanceIntent();
      store.update((draft) => {
        draft.pendingSelection = target;
      });
      return await admitSessionRoute(target, "default");
    },
    async selectDiscovered(location, page = false) {
      const current = !page &&
        resources.tabs(location).rememberedFor("discovered");
      if (current) {
        return await selectSession({
          sidecarId: location.sidecarId,
          sessionID: current,
        });
      }
      return navigation.open(discoveredPageHash(location), undefined, {
        page: true,
      });
    },
    selectTask(project, id) {
      const task = findTask(project, id) ??
        resources.inbox(project.sidecarId).allTasks?.().find((candidate) =>
          candidate.id === id
        );
      const target = resolveTaskSelectionTarget(
        project,
        task,
        (directory) =>
          resources.projectDirectory?.(project.sidecarId, directory) ??
            directory,
      );
      navigation.open(projectHash(target), undefined, {
        page: true,
        taskID: id,
      });
      return Promise.resolve();
    },
    back: () => navigation.go(-1),
    forward: () => navigation.go(1),
    traverse: (direction) => navigation.traverse(direction === "back" ? -1 : 1),
    dispatchCreate,
    openDraft,
    renameDraft,
    discardDraft,
    sendDraft,
    setDraftPermissionAuto,
    scopeKeyFor(selection: Selection): string {
      const key = sessionKey(selection.sidecarId, selection.sessionID);
      return adoptedScopeKeys.get(key) ?? key;
    },
    draftReload,
    recoverDeletedPrompt,
    cancelDeletedRecovery,
    createOffer() {
      if (
        pendingSelectionChangesPane(
          store.state.pendingSelection,
          pane().session,
        )
      ) {
        return;
      }
      const intent = taskNavigation.creation();
      if (intent?.kind !== "task" || !resources.connected(intent.sidecarId)) {
        return;
      }
      if (
        resources.adapterSettings(intent.sidecarId)?.every(function off(item) {
          return !item.applied;
        })
      ) return;
      return sessionCreationOffer(intent);
    },
    fail,
    clearError,
    closeSettings() {
      const resume = behindSettings;
      closeSettings();
      if (!resume) return;
      behindSettings = undefined;
      routeCause = resume.cause;
      try {
        applyRoute(
          resume.entry.hash,
          resume.entry,
          "command",
          resume.retention,
        );
      } finally {
        routeCause = "default";
      }
    },
    openAttention: (target) => openProject(target, true),
    openProject,
    openChild: (id, published) => openSession(actions.child(id), published),
    projectHome: () =>
      !!store.state.project &&
      projectPage(store.state.project),
    close: (target) => releaseSession(target, "kept"),
    async closeNested({ sidecarId, sessionID }) {
      const intent = revision, selected = session.state.selection;
      const active = selected?.sidecarId === sidecarId
        ? selected.sessionID
        : undefined;
      const descendants = actions.familyEntries({ sidecarId, sessionID })
        .filter(({ id }) => id !== sessionID);
      // Leave the active view until last so its handoff cannot pick a session
      // that this same action is about to close.
      for (
        const { id } of descendants.toSorted((a, b) =>
          Number(a.id === active) - Number(b.id === active)
        )
      ) {
        if (intent !== revision) {
          return releaseFeedback(
            "Stopped closing nested sessions",
            changedRelease,
            { sidecarId, sessionID },
          );
        }
        const target = { sidecarId, sessionID: id };
        if (actions.eligibility(target).close) {
          const released = await releaseSession(target, "kept");
          if (!released) return released;
        }
      }
      return true;
    },
    remove: (target) => releaseSession(target, "dropped"),
    confirmFork,
    available(input) {
      if (!input && store.state.destinationLoad) return false;
      const target = taskNavigation.creation(input) ?? creationTarget(input);
      return !!target && resources.connected(target.sidecarId);
    },
    async createDraft(input) {
      if (!input && store.state.destinationLoad) return;
      const captured = taskNavigation.creation(input);
      if (captured) {
        if (!resources.connected(captured.sidecarId)) return;
        openDraft(captured);
        return;
      }
      if (taskNavigation.follow()?.kind === "task") return;
      const target = creationTarget(input);
      if (!target || !resources.connected(target.sidecarId)) return;
      const sidecarId = target.sidecarId, intent = revision;
      const directory = "directory" in target
        ? target.directory
        : await actions.directory(target);
      if (intent === revision) {
        openDraft({ kind: "project", sidecarId, directory });
      }
    },
    async create(input) {
      if (!input && store.state.destinationLoad) return;
      const captured = taskNavigation.creation(input);
      if (captured) return await dispatchCreate(captured);
      if (taskNavigation.follow()?.kind === "task") return;
      const target = creationTarget(input);
      if (!target) return;
      const sidecarId = target.sidecarId, intent = revision;
      const directory = "directory" in target
        ? target.directory
        : await actions.directory(target);
      if (intent === revision) {
        await dispatchCreate({ kind: "project", sidecarId, directory });
      }
    },
    showSettings() {
      const entry = navigation.current(),
        cause = pendingRoute?.cause ?? failedRoute?.cause ?? "default";
      const retention = pendingRoute?.retention ?? failedRoute?.retention;
      const resume = store.state.destinationLoad && entry && {
        entry,
        cause,
        retention,
      };
      advanceIntent(true);
      behindSettings = resume;
      store.update((draft) => {
        draft.settings = true;
      });
    },
    async removeServer(id) {
      const revisionAtInvocation = revision;
      const target = { sidecarId: id }, blocked = "Server not removed";
      const keys = () => {
        const selected = session.state.selection;
        const keys = o.drafts.serverKeys(id);
        if (selected?.sidecarId === id) {
          keys.push(sessionKey(id, selected.sessionID));
        }
        return keys;
      };
      const discard = await guard.release({
        draft: "dropped",
        keys,
        message: "Discard your unsent input before removing this server?",
      });
      if (!discard) return releaseFeedback("cancelled");
      if (revisionAtInvocation !== revision) {
        return releaseFeedback(blocked, changedRelease, target);
      }
      if (!discard.current()) {
        return releaseFeedback(blocked, changedDrafts, target);
      }
      // Settings can supersede the pending lookup without changing the URL.
      const hash = navigation.current()?.hash ?? "";
      const acceptedServer = (route(hash) ?? projectRoute(hash))?.sidecarId;
      if (
        (acceptedServer === id || session.state.selection?.sidecarId === id ||
          pendingRoute?.target.sidecarId === id ||
          store.state.project?.sidecarId === id) &&
        !navigation.open("", "replace")
      ) {
        return releaseFeedback(blocked, changedRelease, target);
      }
      for (const pending of creations.values()) {
        if (pending.row.target.sidecarId === id) cancelCreation(pending);
      }
      resources.remove(id);
      discard.discard();
      return true;
    },
    observeView(value) {
      if (value.selected && store.state.destinationLoad) return;
      // View effects may publish late. Only the accepted route can own memory.
      if (
        value.selected &&
        (value.selected.sidecarId !== session.state.selection?.sidecarId ||
          value.selected.sessionID !== session.state.selection?.sessionID)
      ) return;
      if (
        !value.selected ||
        projectPreviewPending() ||
        !!pendingRoute?.previewed ||
        !!pendingTask?.previewed
      ) {
        if (!value.selected) {
          deferredView = undefined;
          const target = store.state.project;
          if (
            projectRoute(navigation.current()?.hash ?? "") && target &&
            value.directory === target.directory &&
            !value.settings
          ) {
            observeProject(target, value.connected);
            resolveProject();
          } else {
            viewed = "";
            acknowledging = undefined;
          }
        } else {
          deferredView = value;
        }
        return;
      }
      deferredView = undefined;
      // Scope/row readiness belongs to the accepted metadata index. Transcript
      // hydration gates seen bookkeeping below, never mounting the project list.
      const indexed = resources.entry(
        value.selected.sidecarId,
        value.selected.sessionID,
      );
      const directory = indexed?.directory ??
        (!value.loading ? value.directory : undefined);
      if (directory && !value.settings && value.connected) {
        const follow = taskNavigation.follow();
        const family = follow?.kind === "task" || follow?.kind === "discovered"
          ? follow
          : undefined;
        const location = family ??
          { sidecarId: value.selected.sidecarId, directory };
        const presented = presentation(
          location,
          family ? undefined : indexed?.projectID,
        );
        project(presented);
        remember(location, value.selected.sessionID);
        if (indexed) {
          navigation.describe(hashFor(value.selected), {
            title: indexed.title,
            project: resources.checkoutLabel(
              presented.sidecarId,
              presented.directory,
            ),
          });
        }
      }
      const seenDirectory = value.directory ??
        (value.unseen !== undefined ? indexed?.directory : undefined);
      if (
        !seenDirectory || value.loading ||
        value.settings || !value.connected
      ) {
        return;
      }
      const target = value.selected,
        key = sessionKey(target.sidecarId, target.sessionID);
      if (viewed !== key || viewedRevisit !== store.state.revisit) {
        viewed = key;
        viewedFinish = 0;
        viewedRun = undefined;
        viewedRevisit = store.state.revisit;
        const token: SeenAcknowledgementToken = {
          key,
          finish: value.finish,
          runID: value.runID,
        };
        acknowledging = token;
        void resources.inbox(target.sidecarId).openSession(
          target.sessionID,
          seenDirectory,
          value.finish,
        ).then(() => {
          if (viewed === key && value.finish >= viewedFinish) {
            viewedFinish = value.finish;
            viewedRun = value.runID;
          }
        }, fail).finally(() => {
          if (acknowledging === token) acknowledging = undefined;
        });
      } else if (
        needsSeenAcknowledgement({
          key,
          finish: value.finish,
          runID: value.runID,
          unseen: value.unseen,
          viewedFinish,
          viewedRun,
          acknowledging,
        })
      ) {
        const presence = o.presence();
        if (presence.focused && presence.visible) {
          const token: SeenAcknowledgementToken = {
            key,
            finish: value.finish,
            runID: value.runID,
          };
          acknowledging = token;
          void resources.sidecars.connection(target.sidecarId).rpc.call(
            "sessions.seen",
            {
              sessionID: target.sessionID,
              terminal: value.finish,
              ...(value.runID ? { runID: value.runID } : {}),
            },
          ).then(() => {
            if (viewed === key && value.finish >= viewedFinish) {
              viewedFinish = value.finish;
              viewedRun = value.runID;
            }
          }, fail).finally(() => {
            if (acknowledging === token) acknowledging = undefined;
          });
        }
      }
    },
    start: navigation.start,
    stop() {
      if (stopped) return;
      stopped = true;
      recoveryController?.abort();
      advanceIntent();
      acknowledging = undefined;
      committedPane = undefined;
      explicitlyAdmitted = undefined;
      navigation.stop();
      releaseHistory();
      releaseLocations();
      releaseConnection();
      indexBaselines.clear();
      acceptedLocations.clear();
    },
  };
  return api;
}
