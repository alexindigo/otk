// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type ContainerTerminalStatus,
  instanceLabel,
  OTHER_PROGRAM_ID,
  resolveHydrationSettings,
  SESSION_LIST_SIZE,
  shouldApplyFormsPendingRevision,
} from "@otk/protocol";
import {
  bindProjectSigning,
  createSigning,
  type ProjectSigning,
  type Signing,
} from "./signing.ts";
import { createTargets, type Targets, targetScopeChoices } from "./targets.ts";
import { createPlugins, type Plugins } from "./plugins.ts";
import { createStorageUsage, type StorageUsageOwner } from "./storage-usage.ts";
import type {
  AdapterSetting,
  CapabilityName,
  IndexEntry,
  PermissionPreview,
  Preferences,
  ProjectEditTarget,
  ProjectLocation,
  ProjectMove,
  ProjectPatch,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
  SessionTreeTarget,
  ShellLayout,
} from "@otk/protocol";
import { type ApprovalModel, createApprovals } from "./approvals.ts";
import {
  type AttentionProjection,
  createAttentionProjection,
  type EntryChanges,
} from "./entry-observations.ts";
import type { SidecarConnection } from "./connection.ts";
import type { RequestOptions } from "./requests.ts";
import {
  createProjectSettingChoices,
  executionChoiceKey,
} from "./project-setting-choices.ts";
import type {
  ClientIndex,
  IndexChanges,
  MergedEntry,
  MergedMetadata,
} from "./index.ts";
import {
  createInbox,
  createProjectDirectoryIndex,
  type EntityOverlayContext,
  type InboxModel,
  inboxPatchChangesRoster,
  projectHierarchy,
} from "./inbox.ts";
export { inboxPatchChangesRoster } from "./inbox.ts";
import {
  cachedCapabilityDeclared,
  type CachedProject,
  type CachedRoster,
  type CachedServerCapabilities,
  hasCachedProjectTasks,
  LocalCache,
  type LocalCacheOptions,
  mergeCachedProjectSessions,
  patchCachedProject,
  selectCachedProjectPreview,
  selectCachedSessionPreview,
  selectWarmProjectDirectories,
} from "./local-cache.ts";
import {
  deliveredProjectTasks,
  MetadataHydrator,
  projectScopesKey,
} from "./metadata-hydrator.ts";
import {
  createProjectProjection,
  type ProjectProjectionRow,
} from "./project-projection.ts";
import {
  projectReleased,
  removedProjects,
  retainedProjectDirectories,
} from "./project-retention.ts";
import { route, type Selection } from "./session.ts";
import { instance } from "./harnesses.ts";
import {
  draftRoute,
  projectRoute,
  type ProjectSelection,
} from "./project-navigation.ts";
import {
  type ClientSidecars,
  connectionGeneration,
  LOCAL_SIDECAR,
  type SidecarState,
} from "./sidecars.ts";
import { createState, type StateFactory } from "./state.ts";
import type { ProviderControls } from "./providers.ts";
import { createServerProviders } from "./server-providers.ts";
import {
  createKnowledgeSearch,
  type KnowledgeSearch,
} from "./knowledge-search.ts";
import type { ProviderDialogTarget } from "@otk/protocol";
import {
  createProgress,
  type ProgressDisplay,
  scopedProgressDisplay,
} from "./progress.ts";
import {
  type ClientTabs,
  collectSessionMapInputs,
  createTabs,
  projectSessionMap,
  sessionMapRows,
  type TabInput,
} from "./tabs.ts";
import {
  createTaskActions,
  createTaskIntents,
  previewTaskMembership,
  type TaskActions,
} from "./task-actions.ts";
import { createProjectNameWrites } from "./project-name-writes.ts";
import type { SessionListRow } from "./session-tree.ts";
import { createServerSessionRows } from "./server-session-rows.ts";
import {
  discoveredMembership,
  discoveredScopes,
} from "./discovered-membership.ts";
import {
  createSessionFacts,
  deliveredSession,
  indexedSession,
  listedSession,
  type SessionRecord,
  sessionRecord,
  type SessionSource,
} from "./session-facts.ts";
import {
  type DisclosureLayoutField,
  disclosureLayoutField,
  entityKey,
  entityRequiresVisibility,
} from "@otk/protocol";
import type { DirectoryCatalogLease } from "./directory-catalogs.ts";
import type { FrecencyCatalogLease } from "./frecency-catalogs.ts";
import { createServerCatalogs } from "./server-catalogs.ts";
import {
  type CatalogConnection,
  type CatalogOwner,
  createCatalogResource,
} from "./catalog-resource.ts";
import {
  cachedProjectSessionRows,
  createSessionLists,
} from "./session-lists.ts";
import type { CollectionState, ReadState } from "./collection-state.ts";
import { createProjectOrder, orderProjectRows } from "./project-order.ts";
import {
  collectionProgramMethod,
  createPrograms,
  type ProjectProgram,
} from "./programs.ts";
import { createFileFacts, type FileFacts } from "./file-facts.ts";
import { reportDiagnostic } from "./diagnostics.ts";
import type { NotificationLocation } from "./notifications.ts";
import { sessionTitle } from "./session-title.ts";
import {
  createNativeProjectSettings,
  nativeProjectRoute,
  type NativeProjectSettings,
} from "./native-project-settings.ts";
import {
  createExecutionEditor,
  type ExecutionEditor,
} from "./execution-editor.ts";
import {
  type ExecutionIndicator,
  executionIndicator,
} from "./execution-owner.ts";
import {
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { RequestReleased } from "./failures.ts";
import { createShellLayout } from "./shell-layout.ts";
import {
  type AdapterToggleOutcome,
  parseAdapterUnprovenFailure,
} from "./adapter-settings.ts";
import {
  computeUnsentDraftOverlay,
  diffOverlayKeys,
  type DraftSessionLocation,
  type PendingDraftLocation,
} from "./draft-attention.ts";
import type { EntityTransition } from "./entity-state.ts";

export interface FrameObserver {
  frame?(id: string, frame: ServerFrame, accepted: boolean): void;
  removed?(id: string): void;
  cache?(id: string, kind: "hydrated" | "cleared"): void;
  projects?(id: string): void;
  /** Session records changed: read from storage or delivered by the server. */
  sessions?(id: string, sessionIDs: readonly string[]): void;
}
type ServerProjectRow = ProjectProjectionRow & {
  sidecarId: string;
  label: string;
  otkProjectID?: string;
  program?: ProjectProgram;
  unsettled?: boolean;
};
type ProgramMutation = Exclude<
  Extract<RpcMethod, `programs.${string}`>,
  `programs.container.${string}`
>;
export type ProjectSettingsTarget = ProjectSelection & {
  label: string;
  projectID?: string;
  nativeProjectID?: string;
};
export interface ProjectSettingsSession {
  readonly native: NativeProjectSettings;
  readonly execution?: ExecutionEditor;
  readonly signing?: ProjectSigning;
  dispose(): void;
}
export interface DraftCatalogBorrower {
  readonly leases: ReadonlyMap<string, DirectoryCatalogLease>;
  selected(): DirectoryCatalogLease | undefined;
  select(instanceID: string | undefined): void;
  dispose(): void;
}

export interface ServerResources {
  storageUsage(id: string): StorageUsageOwner;
  knowledgeSearch(sidecarId: string): KnowledgeSearch;
  adapterSettings(id: string): readonly AdapterSetting[] | undefined;
  pendingAdapter(kind: string): boolean | undefined;
  setAdapterSetting(
    kind: string,
    enabled: boolean,
    force?: boolean,
  ): Promise<AdapterToggleOutcome>;
  providerControls(
    id: string,
    scope?: ProviderDialogTarget,
    unavailable?: string,
  ): ProviderControls;
  chooseProviderInstance(id: string, instance: string): void;
  providerTarget(
    id: string,
    selection?: Selection,
    instanceID?: string,
  ): {
    key: string;
    scope: ProviderDialogTarget;
    choices?: { selected: string; options: { value: string; label: string }[] };
    unavailable?: string;
  } | undefined;
  observeProviders(
    id: string,
    listener: () => void,
    instance?: string,
  ): () => void;
  mutateProgram<M extends ProgramMutation>(
    sidecarId: string,
    method: M,
    params: RpcParams<M>,
  ): Promise<RpcResult<M>>;
  forms(id: string): readonly import("@otk/protocol").FormRequest[];
  progress(server: string, directory?: string): ProgressDisplay;
  ownsFailure?(cause: unknown): boolean;
  scope(
    project?: ProjectSelection,
    sessions?: string[],
    selected?: Selection,
    crumbs?: string[],
  ): void;
  visibleRows(
    project: ProjectSelection,
    rows: readonly string[],
    query?: string,
    surface?: "sessions" | "discovered",
  ): void;
  historyNeighbors(neighbors: readonly Selection[]): void;
  retainSessionReference(sidecarId: string, sessionID: string): () => void;
  projectSession(
    project: ProjectSelection,
    preferred?: string,
    attention?: boolean,
    includeDestination?: boolean,
  ): Promise<import("@otk/protocol").ProjectDefault>;
  /** Synchronous LocalCache preview for instant project switch before RPC settles. */
  cachedProjectPreview?(
    project: ProjectSelection,
    preferred?: string,
  ): {
    selection: Selection;
    destination: import("@otk/protocol").TaskDestination;
  } | undefined;
  /** Synchronous LocalCache preview for a session URL before live destination settles. */
  cachedSessionPreview?(
    target: Selection,
  ): {
    selection: Selection;
    destination: import("@otk/protocol").TaskDestination;
  } | undefined;
  /** Presentation routing only; native/persisted directories remain unchanged. */
  projectDirectory?(
    sidecar: string,
    directory: string,
    repoID?: string,
  ): string;
  projectReleased?(target: { sidecarId: string; sessionID: string }): boolean;
  sidecars: ClientSidecars;
  inbox(id: string): InboxModel;
  localCache?(id: string): LocalCache;
  visibleCommands?():
    | import("./catalog-resource.ts").CatalogOwner<
      import("@otk/protocol").CommandOption[]
    >
    | undefined;
  directoryCatalog(
    id: string,
    directory: string,
    sessionID?: string,
  ): DirectoryCatalogLease;
  draftCatalogs?(
    id: string,
    directory: string,
    instanceIDs: readonly string[],
    selectedInstance?: string,
  ): DraftCatalogBorrower;
  canOpenProjectSettings(target: ProjectSelection): boolean;
  openProjectSettings(
    target: ProjectSettingsTarget,
    reportOperation?: OperationReportPort,
  ): ProjectSettingsSession;
  projectExecution(
    target: ProjectSelection & { label: string; projectID?: string },
  ): ExecutionEditor | undefined;
  signing(id: string): Signing;
  targets(id: string): Targets;
  plugins(id: string): Plugins;
  projectSigning(
    target: ProjectSelection & { projectID?: string },
  ): ProjectSigning | undefined;
  executionOwner(
    sidecarId: string,
    entry?: Pick<
      import("@otk/protocol").SessionMetadata,
      "directory" | "owner" | "ownerKind" | "ownerSource"
    >,
    directory?: string,
  ): ExecutionIndicator | undefined;
  /** Effective Program of a project or checkout: OTHER_PROGRAM_ID for Other,
   * undefined while the server's Programs or projects are not loaded. */
  projectProgram(project: ProjectSelection): string | undefined;
  projectExecutionTarget(
    project: ProjectSelection,
  ): import("@otk/protocol").ExecutionState | undefined;
  fileFacts(id: string): FileFacts;
  frecencyCatalog(id: string, directory: string): FrecencyCatalogLease;
  permissionPreview(
    target: () =>
      | (ProjectSelection & {
        instance?: string;
        slot?: string;
        place?: string;
      })
      | undefined,
  ): {
    connection(): CatalogConnection;
    resource: CatalogOwner<PermissionPreview>;
  };
  approvals(id: string): ApprovalModel;
  tabs(project: ProjectSelection): ClientTabs;
  bindTaskNavigation?(
    navigation: import("./task-navigation.ts").TaskNavigation,
  ): void;
  holdTaskOrder(project: ProjectSelection): () => void;
  moveProject(sidecarId: string, move: ProjectMove): Promise<void>;
  programs(
    id: string,
  ): Readonly<
    Pick<
      ReturnType<typeof createPrograms>,
      | "ready"
      | "hasData"
      | "auto"
      | "programs"
      | "createdProgram"
      | "retireCreatedProgram"
      | "settled"
      | "unsettledProgram"
      | "pathsEditor"
      | "unsettledProject"
      | "containerSettings"
      | "execution"
      | "effective"
      | "profiles"
      | "profile"
      | "overrides"
    >
  >;
  taskActions(project: ProjectSelection): TaskActions;
  entry(sidecarId: string, sessionID: string): IndexEntry | undefined;
  server(id: string): SidecarState | undefined;
  connected(id: string): boolean;
  linked(id: string, sessionID?: string): boolean;
  rememberSessionOwner(id: string, sessionID: string, owner: string): void;
  advertised(
    id: string,
    capability: CapabilityName,
    sessionID?: string,
  ): boolean;
  declares(id: string, capability: CapabilityName, sessionID?: string): boolean;
  instanceReady(id: string, target?: string): boolean;
  formReady(id: string, request: import("@otk/protocol").FormRequest): boolean;
  containerTerminal(
    id: string,
    sessionID?: string,
  ): (ContainerTerminalStatus & { instanceLabel?: string }) | undefined;
  anyAdvertised(capability: CapabilityName): boolean;
  anyDeclared(capability: CapabilityName): boolean;
  connectionKey(id: string): number | undefined;
  projected(id: string, sessionID: string): IndexEntry | undefined;
  projectedProject(id: string, directory: string): readonly IndexEntry[];
  observeEntries(
    id: string,
    listener: (changes: EntryChanges) => void,
  ): () => void;
  /** Accepted keyed index changes, including digest-only completion, after reduction. */
  observeIndex(
    id: string,
    listener: (changes: IndexChanges) => void,
  ): () => void;
  entries(): MergedEntry[];
  metadataEntries(): MergedMetadata[];
  /** Unprojected metadata borrowed from the shared keyed-index owner. */
  indexEntries(sidecar: string): readonly IndexEntry[];
  confirmSessionWrite?(
    sidecar: string,
    receipt: import("@otk/protocol").ContentSession,
    field: "title" | "archived",
  ): void;
  indexChanges(sidecar: string): IndexChanges | undefined;
  projectEntries(project: ProjectSelection): MergedEntry[];
  projectMetadata(project: ProjectSelection): readonly MergedMetadata[];
  metadataEntry(
    sidecarId: string,
    sessionID: string,
  ): MergedMetadata | undefined;
  /** The indexed title, else the one the session's own record carries. */
  sessionTitle?(sidecarId: string, sessionID: string): string | undefined;
  /** What the session says about itself, whether or not an index holds it. */
  sessionRecord?(
    sidecarId: string,
    sessionID: string,
  ): SessionRecord | undefined;
  sessionRows(project: ProjectSelection, query?: string): SessionListRow[];
  taskSessionMap(
    project: ProjectSelection,
    taskID: string,
  ): CatalogOwner<readonly import("./tabs.ts").SessionMapSession[]>;
  projectSessionMapCollection(
    project: ProjectSelection,
    query?: string,
    filters?: import("./tabs.ts").SessionMapFilters,
  ): ReadState<SessionListRow[]> & {
    filterCounts: import("./tabs.ts").SessionMapFilterCounts;
    session(id: string): import("./tabs.ts").SessionMapSession | undefined;
  };
  projectContents(project: ProjectSelection): CollectionState;
  sessionCollection(project: ProjectSelection, query?: string): {
    state: ReadState<SessionListRow[]>;
    rows: SessionListRow[];
    discoveredLamp: import("@otk/protocol").EntityLamp;
    discoveredDependencies?: number;
    discoveredUnsentDrafts?: number;
    discovered: {
      state: ReadState<SessionListRow[]>;
      rows: SessionListRow[];
    };
    progress: ProgressDisplay;
  };
  projectsReady(): boolean;
  projectProgress(
    project: ProjectSelection,
  ): { busy: boolean; announcement: string };
  projectRow(
    project: ProjectSelection,
    now: number,
  ): ProjectProjectionRow | undefined;
  duplicateProjectName(name: string): boolean;
  checkoutLabel(sidecarId: string, directory: string): string;
  projectLabel(sidecarId: string, directory: string): string;
  notificationLocation(
    target: { sidecar: string; session?: string },
    operation?: import("./notifications.ts").Note["operation"],
  ): NotificationLocation | undefined;
  updateProject(
    target: ProjectSelection & ProjectEditTarget,
    patch: ProjectPatch,
  ): Promise<void>;
  projects(
    now: number,
  ): ServerProjectRow[];
  /** The connection's entity states, for lamps and emphasis (decision 62). */
  entities(server: string): import("./entity-state.ts").EntityStateStore;
  syncDraftAttention?(origin?: EntityTransition["origin"]): void;
  draftSessionForProject?(project: ProjectSelection): string | undefined;
  draftSessionsForProject?(project: ProjectSelection): readonly string[];
  draftPendingForProject?(
    project: ProjectSelection,
  ): readonly PendingDraftLocation[];
  tabSnapshot(project: ProjectSelection): TabInput;
  syncTabs(
    project: ProjectSelection,
    input: TabInput,
    selected?: Selection,
  ): void;
  historySources(): { id: string; connection: SidecarConnection }[];
  receive(id: string, frame: ServerFrame): void;
  observe(observer: FrameObserver): () => void;
  add(url: string, label: string): Promise<string>;
  remove(id: string): void;
  shellLayout(): ShellLayout;
  disclosureStatus: ReturnType<typeof createShellLayout>["disclosureStatus"];
  discoveredCollapse(collapsed: boolean): Promise<void>;
  layout(patch: Partial<ShellLayout>, published?: () => void): Promise<void>;
  projectCollapse(project: ProjectSelection, collapsed: boolean): Promise<void>;
  treeCollapse(target: SessionTreeTarget, collapsed: boolean): Promise<void>;
  rememberLocation(location: ProjectLocation): Promise<void>;
  inactive(project: ProjectSelection, inactive: boolean): Promise<void>;
  setProgramContainer(
    setting: import("@otk/protocol").ProgramContainer,
  ): Promise<void>;
  changeProgramContainer(action: "start" | "stop"): Promise<void>;
  setExecution(
    sidecarId: string,
    setting: import("@otk/protocol").ExecutionSet,
  ): Promise<void>;
  controlExecution(
    sidecarId: string,
    action: "start" | "stop",
    target: import("@otk/protocol").ProgramContainerAction,
  ): Promise<void>;
  applyExecutionTemplate(sidecarId: string, instance: string): Promise<void>;
  upgradeExecutionContainer(
    sidecarId: string,
    instance: string,
  ): Promise<{ drainID: string; targetInstance?: string }>;
  drainExecutionContainer(
    sidecarId: string,
    instance: string,
    target?: string,
  ): Promise<{ drainID: string; targetInstance: string }>;
  cancelExecutionDrain(sidecarId: string, instance: string): Promise<void>;
  setPreference(
    key: keyof Preferences,
    value: unknown,
    options?: RequestOptions,
  ): Promise<Preferences>;
  setRecentModels(value: Preferences["models.recent"]): Promise<Preferences>;
  chooseAutoPrograms(id: string, value: boolean): void;
  requestedAutoPrograms(id: string): boolean | undefined;
  chooseExecution(id: string, setting: RpcParams<"execution.set">): void;
  requestedExecution(
    id: string,
    scope: RpcParams<"execution.set">["scope"],
  ): RpcParams<"execution.set"> | undefined;
  chooseTemplates(id: string, templates: string[]): void;
  requestedTemplates(id: string): string[] | undefined;
  chooseInactive(target: ProjectSelection, inactive: boolean): void;
  requestedInactive(target: ProjectSelection): boolean | undefined;
  stop(): void;
}

/** Capture last-known server and per-instance capabilities for LocalCache
 * cold-reload and reconnect admission before live welcome settles. */
export function snapshotServerCapabilities(
  state: Pick<SidecarState, "capabilities" | "roster"> | undefined,
): CachedServerCapabilities | undefined {
  if (!state) return undefined;
  if (state.roster && state.roster.instances.length > 0) {
    const instances: Record<string, readonly CapabilityName[]> = {};
    for (const item of state.roster.instances) {
      instances[item.id] = [...item.capabilities];
    }
    return {
      capabilities: [...state.capabilities],
      defaultInstance: state.roster.default,
      instances,
    };
  }
  return { capabilities: [...state.capabilities] };
}

/** Pick only the active/target project directories to hydrate eagerly on boot
 * from LocalCache instead of reading every cached project in IndexedDB. */
export function shouldFetchColdProjectTasks(input: {
  welcomed: boolean;
  attached: boolean;
  hasProjectTasks: boolean;
}): boolean {
  return input.welcomed && input.attached && !input.hasProjectTasks;
}

/** Resolve the catalog routing target, returning undefined pre-welcome before
 * roster or server capabilities arrive so no route-less host partition forms. */
export function resolveCatalogTarget(input: {
  welcomed: boolean;
  hasRoster: boolean;
  hasCapabilities: boolean;
  rosteredTarget: string | undefined;
}): string | undefined {
  if (input.hasRoster) return input.rosteredTarget;
  if (!input.welcomed && !input.hasCapabilities) return undefined;
  return "";
}

/** The session a page load shows, known from its URL before any other data. */
export function bootTranscript(
  sidecarId: string,
  hash: string | undefined,
): string | undefined {
  const selected = hash ? route(hash) : undefined;
  return selected?.sidecarId === sidecarId ? selected.sessionID : undefined;
}

/** Determine which canonical directory an inbox.snapshot authoritatively
 * delivers tasks for. An explicit `taskDirectory: null` is unscoped and
 * must never poison LocalCache via deliveredProjectTasks. */
export function resolveSnapshotDeliveredDirectory(input: {
  taskDirectory?: string | null;
  epoch?: number;
  viewDirectoryEpoch: number;
  viewDirectory?: string;
}): string | undefined {
  if (input.taskDirectory === null) return undefined;
  if (typeof input.taskDirectory === "string") {
    return input.epoch === undefined || input.epoch >= input.viewDirectoryEpoch
      ? input.taskDirectory
      : undefined;
  }
  return input.epoch !== undefined && input.epoch >= input.viewDirectoryEpoch
    ? input.viewDirectory
    : undefined;
}

/** Persist opened session marks to LocalCache only when the inbox is ready
 * and the project has a live authoritative task scope, so unscoped snapshots
 * never overwrite cached openedSessions with an empty map. */
export function canPersistProjectOpenedSessions(input: {
  ready: boolean;
  hasLiveScope: boolean;
}): boolean {
  return input.ready && input.hasLiveScope;
}

/** Decide whether an in-memory or freshly loaded CachedProject still needs
 * application into Inbox/listOwners, allowing taskless placeholders to
 * upgrade once real task inventory arrives. */
export function shouldApplyCachedProject(
  cached: CachedProject | undefined,
  applied: ReadonlySet<string>,
  appliedTasks: ReadonlySet<string>,
): boolean {
  if (!cached) return false;
  if (!applied.has(cached.directory)) return true;
  return hasCachedProjectTasks(cached) &&
    !appliedTasks.has(cached.directory);
}

export function selectEagerCacheDirectories(input: {
  sidecarId: string;
  roster: Pick<CachedRoster, "projects" | "summaries" | "projectLocations">;
  hash?: string;
  activeDirectory?: string;
  requestedDirectories?: Iterable<string>;
  requestedSessions?: Iterable<Pick<Selection, "sessionID" | "rootID">>;
  sessionDirectory?: (sessionID: string) => string | undefined;
}): string[] {
  const summaries = input.roster.summaries ?? {};
  const index = createProjectDirectoryIndex(summaries);
  const known = new Set<string>([
    ...input.roster.projects.map((project) => project.directory),
    ...Object.keys(summaries),
  ]);
  if (!known.size) return [];
  const targets = new Set<string>();
  const addKnown = (directory: string | undefined) => {
    if (!directory) return;
    const resolved = index.resolve(directory);
    if (known.has(resolved)) targets.add(resolved);
    else if (known.has(directory)) targets.add(directory);
  };
  const locations = input.roster.projectLocations ?? [];
  const locationDirectory = (sessionID: string | undefined) => {
    if (!sessionID) return undefined;
    for (let i = locations.length - 1; i >= 0; i--) {
      const loc = locations[i];
      if (loc.sidecarId === input.sidecarId && loc.sessionID === sessionID) {
        return loc.directory;
      }
    }
    return undefined;
  };
  const resolveTargetDirectory = (
    target: Pick<Selection, "sessionID" | "rootID">,
  ) =>
    input.sessionDirectory?.(target.sessionID) ??
      (target.rootID ? input.sessionDirectory?.(target.rootID) : undefined) ??
      locationDirectory(target.sessionID) ??
      locationDirectory(target.rootID);
  addKnown(input.activeDirectory);
  if (input.requestedDirectories) {
    for (const directory of input.requestedDirectories) addKnown(directory);
  }
  if (input.requestedSessions) {
    for (const target of input.requestedSessions) {
      addKnown(resolveTargetDirectory(target));
    }
  }
  if (input.hash) {
    const project = projectRoute(input.hash);
    if (project?.sidecarId === input.sidecarId) addKnown(project.directory);
    const draft = draftRoute(input.hash);
    if (draft?.sidecarId === input.sidecarId) addKnown(draft.directory);
    const selected = route(input.hash);
    if (selected?.sidecarId === input.sidecarId) {
      addKnown(resolveTargetDirectory(selected));
    }
  }
  if (targets.size > 0) return [...targets];
  const visits = new Map(
    input.roster.projects.map((project) => [
      project.directory,
      project.lastVisit ?? 0,
    ]),
  );
  let best: string | undefined;
  let bestScore = -1;
  for (const directory of known) {
    const score = Math.max(
      summaries[directory]?.lastActivity ?? 0,
      visits.get(directory) ?? 0,
    );
    if (best === undefined || score > bestScore) {
      best = directory;
      bestScore = score;
    }
  }
  return best ? [best] : [];
}

/** Extract live opened session marks (`sessionID -> openedAt`) belonging to one
 * project so `LocalCache` can restore all active task sessions on switch/reload. */
export function projectOpenedSessions(input: {
  scopes: ReadonlySet<string>;
  tasks: readonly import("@otk/protocol").TaskRecord[];
  entities:
    | Readonly<Record<string, import("@otk/protocol").EntityState>>
    | undefined;
  entry(id: string):
    | {
      directory?: string;
      parentID?: string;
      hierarchy?: { rootID?: string };
    }
    | undefined;
  record?(id: string): { directory?: string; parentID?: string } | undefined;
}): Record<string, number | null> {
  const result: Record<string, number | null> = {};
  if (!input.entities) return result;
  const openRoots = new Set<string>();
  const closedRoots = new Set<string>();
  for (const task of input.tasks) {
    const bucket = task.closed ? closedRoots : openRoots;
    for (const id of task.sessions) bucket.add(id);
    if (task.reopenSession) bucket.add(task.reopenSession);
  }
  const rootOf = (id: string): string | undefined => {
    const indexed = input.entry(id)?.hierarchy?.rootID;
    if (indexed) return indexed;
    let cur: string | undefined = id;
    const seen = new Set<string>();
    let last: string | undefined;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      last = cur;
      if (openRoots.has(cur) || closedRoots.has(cur)) return cur;
      cur = input.entry(cur)?.parentID ?? input.record?.(cur)?.parentID;
    }
    return last;
  };
  for (const entity of Object.values(input.entities)) {
    if (entity.kind !== "session" || !entity.opened) continue;
    const root = rootOf(entity.id);
    if (root && closedRoots.has(root)) continue;
    const inTask = openRoots.has(entity.id) || (!!root && openRoots.has(root));
    const directory = input.entry(entity.id)?.directory ??
      input.record?.(entity.id)?.directory;
    if (inTask || (directory !== undefined && input.scopes.has(directory))) {
      result[entity.id] = entity.openedAt ?? null;
    }
  }
  return result;
}

/** Global opened marks are not project membership. Admit scoped facts and
 * explicit task members, including members in a different native checkout. */
export function sessionBelongsToProjectPreview(
  fact: Pick<SessionRecord, "id" | "directory">,
  scopes: ReadonlySet<string>,
  taskSessionIDs: ReadonlySet<string>,
): boolean {
  return scopes.has(fact.directory) || taskSessionIDs.has(fact.id);
}

/** Connection-local resources and projections; consumers observe frames after reduction. */
export function createServerResources(o: {
  sidecars(
    receive: (id: string, frame: ServerFrame) => boolean | void,
    instanceProfile: NonNullable<
      import("./sidecars.ts").SidecarsOptions["instanceProfile"]
    >,
  ): ClientSidecars;
  index: ClientIndex;
  factory?: StateFactory;
  error?: (error: unknown) => void;
  diagnostic?: (error: unknown) => void;
  reportOperation?: OperationReportPort;
  layoutStorage?: Parameters<typeof createShellLayout>[0]["storage"];
  approvalStorage?: Storage | null;
  localCacheOptions?: (id: string) => LocalCacheOptions;
  openExecutionSettings?(
    target: ProjectSelection & { projectID: string },
  ): void | Promise<void>;
  retirePermissionActivityDisclosures?(sidecarId: string): void;
  draftAttention?: {
    unsentKeys(sidecarId: string): readonly string[];
    location(key: string): DraftSessionLocation | undefined;
    rememberLocation(key: string, location: DraftSessionLocation): void;
    pruneLocations?(sidecarId: string, activeKeys: readonly string[]): void;
    pendingDrafts?(): readonly PendingDraftLocation[];
  };
  /** One release input for catalog warm-up. Until decision 30, acquisition is page-ready. */
  pageReady?: (
    project: ProjectSelection,
    release: () => void,
  ) => void | (() => void);
}): ServerResources {
  const factory = o.factory ?? createState;
  const adapters = factory({
    servers: {} as Record<string, readonly AdapterSetting[] | undefined>,
    pending: {} as Record<string, boolean | undefined>,
  });
  function adapterSettings(id: string) {
    return adapters.state.servers[id];
  }
  function pendingAdapter(kind: string) {
    return adapters.state.pending[kind];
  }
  async function setAdapter(
    kind: string,
    enabled: boolean,
    force = false,
  ): Promise<AdapterToggleOutcome> {
    const row = adapterSettings(LOCAL_SIDECAR)?.find(function matches(item) {
      return item.kind === kind;
    });
    if (
      !row || row.locked || pendingAdapter(kind) !== undefined ||
      !connected(LOCAL_SIDECAR)
    ) return { kind: "failed" };
    adapters.update(function request(draft) {
      draft.pending[kind] = enabled;
    });
    try {
      await sidecars.connection(LOCAL_SIDECAR).rpc.call(
        "adapters.set",
        { kind, enabled, ...(force ? { force: true } : {}) },
        { presentation: "feature-owned" },
      );
      return { kind: "ok" };
    } catch (cause) {
      if (!force) {
        const unproven = parseAdapterUnprovenFailure(cause);
        if (unproven) return { kind: "unproven", ...unproven };
      }
      o.reportOperation?.(
        operationFailure(cause, {
          facts: { actionLabel: "Saving adapter setting" },
        }),
      );
      return { kind: "failed" };
    } finally {
      adapters.update(function settle(draft) {
        delete draft.pending[kind];
      });
    }
  }
  const shellLayout = createShellLayout({
    factory,
    storage: o.layoutStorage,
    principal: () => sidecars.connection(LOCAL_SIDECAR).principal,
    checkStorage: () => sidecars.connection(LOCAL_SIDECAR).requests,
    failed: o.reportOperation && ((cause, retry, field) => {
      const tree = field.startsWith("tree:") || field.startsWith("project:") ||
        field === "discoveredCollapsed";
      const retire = o.reportOperation?.(operationFailure(cause, {
        facts: tree
          ? {
            actionLabel: "Saving tree layout",
            reason: "Disclosure not saved",
          }
          : { actionLabel: "Saving layout", reason: "Layout not saved" },
        recover: {
          label: "Retry",
          run: () => {
            retire?.();
            return retry();
          },
        },
      }));
    }),
    intent: () => sidecars.connection(LOCAL_SIDECAR).rpc.intent(),
    persist: (patch, intent, expectedLayout, choice) => {
      if (stopped) throw new RequestReleased("Shell layout owner stopped");
      return sidecars.connection(LOCAL_SIDECAR).rpc.call(
        "layout.patch",
        expectedLayout ? { ...patch, expectedLayout } : patch,
        {
          intent,
          ...(expectedLayout ? { choice, presentation: "feature-owned" } : {}),
        },
      );
    },
    persistDisclosure: (
      field: DisclosureLayoutField,
      collapsed,
      intent,
      expectedLayout,
      choice,
    ) => {
      if (stopped) throw new RequestReleased("Disclosure owner stopped");
      const rpc = sidecars.connection(LOCAL_SIDECAR).rpc;
      const options = {
        intent,
        choice,
        presentation: "feature-owned" as const,
      };
      const guard = expectedLayout ? { expectedLayout } : {};
      if (field === "discoveredCollapsed") {
        return rpc.call("layout.patch", {
          discoveredCollapsed: collapsed,
          ...guard,
        }, options);
      }
      if (field.startsWith("project:")) {
        const [sidecarId, directory] = parseJson<[string, string]>(
          field.slice(8),
        );
        return rpc.call("layout.project", {
          sidecarId,
          directory,
          collapsed,
          ...guard,
        }, options);
      }
      const [sidecarId, kind, id] = parseJson<
        [string, SessionTreeTarget["kind"], string]
      >(field.slice(5));
      return rpc.call("layout.tree", {
        sidecarId,
        kind,
        id,
        collapsed,
        ...guard,
      }, options);
    },
  });
  const orders = new Map<string, ReturnType<typeof createProjectOrder>>();
  const localCaches = new Map<string, LocalCache>();
  const hydrators = new Map<string, MetadataHydrator>();
  const historyPendingByServer = new Map<string, Set<string>>();
  const capabilityClock = factory({ revision: 0 });
  const bumpCapabilities = () => {
    capabilityClock.update((draft) => {
      draft.revision++;
    });
  };
  const welcomedServers = new Set<string>();
  const cachedCapabilities = new Map<string, CachedServerCapabilities>();
  const knownSessionOwners = new Map<string, Map<string, string>>();
  const rememberSessionOwners = (
    id: string,
    owners: Iterable<readonly [string, string]>,
    overwrite = true,
  ) => {
    let table = knownSessionOwners.get(id);
    let changed = false;
    for (const [sessionID, owner] of owners) {
      if (!owner) continue;
      if (!table) knownSessionOwners.set(id, table = new Map());
      if (!overwrite && table.has(sessionID)) continue;
      if (table.get(sessionID) !== owner) {
        table.set(sessionID, owner);
        changed = true;
      }
    }
    if (changed) bumpCapabilities();
  };
  const sessionFacts = createSessionFacts(factory);
  /** A session's own record makes it usable before any index names it. What
   * a server says is also kept for the next page load. */
  const learnSessions = (
    id: string,
    records: readonly SessionRecord[],
    source: SessionSource,
  ) => {
    if (stopped || !records.length) return;
    const changed = sessionFacts.learn(id, records, source);
    rememberSessionOwners(
      id,
      records.flatMap((record) => {
        const owner = sessionFacts.get(id, record.id)?.owner;
        return owner ? [[record.id, owner] as const] : [];
      }),
    );
    if (source === "live" && changed.length) {
      void localCaches.get(id)?.saveSessions(changed);
    }
    drainRequestedCacheSessions(id);
    if (!changed.length) return;
    const ids = changed.map(({ id }) => id);
    for (const observer of observers) observer.sessions?.(id, ids);
  };
  const loadSessions = async (id: string, cache: LocalCache) => {
    const expected = cache.principal;
    const records = await cache.loadSessions();
    if (cache.principal === expected) learnSessions(id, records, "saved");
  };
  const notifyCache = (id: string, kind: "hydrated" | "cleared") => {
    for (const observer of observers) observer.cache?.(id, kind);
  };
  const hydratedCacheProjects = new Map<
    string,
    {
      principal: string;
      attempted: Set<string>;
      inFlight: Set<string>;
      applied: Set<string>;
      appliedTasks: Set<string>;
      pendingDirectories: Set<string>;
    }
  >();
  const requestedCacheDirectories = new Map<string, Set<string>>();
  const requestedCacheSessions = new Map<
    string,
    Pick<Selection, "sessionID" | "rootID">[]
  >();
  const cacheAttemptState = (id: string, principal: string) => {
    let state = hydratedCacheProjects.get(id);
    if (!state || state.principal !== principal) {
      hydratedCacheProjects.set(
        id,
        state = {
          principal,
          attempted: new Set(),
          inFlight: new Set(),
          applied: new Set(),
          appliedTasks: new Set(),
          pendingDirectories: new Set(),
        },
      );
    }
    return state;
  };
  const resolveCachedSessionDirectory = (
    id: string,
    target: Pick<Selection, "sessionID" | "rootID">,
  ): string | undefined => {
    const fromFact = sessionFacts.get(id, target.sessionID)?.directory ??
      (target.rootID
        ? sessionFacts.get(id, target.rootID)?.directory
        : undefined);
    if (fromFact) return fromFact;
    const locations = localCaches.get(id)?.roster?.projectLocations ?? [];
    for (let i = locations.length - 1; i >= 0; i--) {
      const loc = locations[i];
      if (
        loc.sidecarId === id &&
        (loc.sessionID === target.sessionID ||
          (target.rootID !== undefined && loc.sessionID === target.rootID))
      ) {
        return loc.directory;
      }
    }
    return undefined;
  };
  const drainRequestedCacheSessions = (id: string) => {
    const pending = requestedCacheSessions.get(id);
    if (!pending?.length) return;
    const remaining: Pick<Selection, "sessionID" | "rootID">[] = [];
    const resolvedDirs: string[] = [];
    for (const target of pending) {
      const dir = resolveCachedSessionDirectory(id, target);
      if (dir) resolvedDirs.push(dir);
      else remaining.push(target);
    }
    if (remaining.length) requestedCacheSessions.set(id, remaining);
    else requestedCacheSessions.delete(id);
    for (const dir of resolvedDirs) ensureCachedProject(id, dir);
  };
  const applyCachedProjects = (
    id: string,
    expected: string,
    projects: readonly CachedProject[],
    options?: { deferNotify?: boolean },
  ) => {
    const cache = localCaches.get(id);
    if (stopped || !cache || cache.principal !== expected || !projects.length) {
      return;
    }
    const state = cacheAttemptState(id, expected);
    const toApply = projects.filter((cached) =>
      shouldApplyCachedProject(cached, state.applied, state.appliedTasks)
    );
    if (!toApply.length) return;
    const taskEntries: CachedProject[] = [];
    for (const cached of toApply) {
      state.attempted.add(cached.directory);
      state.applied.add(cached.directory);
      if (hasCachedProjectTasks(cached)) {
        state.appliedTasks.add(cached.directory);
        taskEntries.push(cached);
      }
      if (cached.sessionOwners) {
        rememberSessionOwners(id, Object.entries(cached.sessionOwners), false);
      }
    }
    // Seed Inbox and listOwners BEFORE learning sessions/notifying so any
    // observer immediately reads restored tasks, opened marks, and rows.
    const model = inbox(id);
    if (!model.state.ready) {
      if (taskEntries.length) {
        if (model.seedProjects) {
          model.seedProjects(
            taskEntries.map((cached) => ({
              directory: cached.directory,
              tasks: cached.tasks,
              ...(cached.openedSessions
                ? { openedSessions: cached.openedSessions }
                : {}),
            })),
          );
        } else {
          for (const cached of taskEntries) {
            model.seedProjectTasks?.(cached.directory, cached.tasks);
            if (cached.openedSessions) {
              model.mergeProjectOpenedMarks?.(
                cached.directory,
                cached.openedSessions,
                { source: "cached" },
              );
            }
          }
        }
      }
      for (const cached of toApply) {
        if (!hasCachedProjectTasks(cached) && cached.openedSessions) {
          model.mergeProjectOpenedMarks?.(
            cached.directory,
            cached.openedSessions,
            { source: "cached" },
          );
        }
      }
    } else {
      for (const cached of toApply) {
        if (
          hasCachedProjectTasks(cached) &&
          model.projectTasks(cached.directory) === undefined
        ) {
          model.mergeProjectTasks?.(cached.directory, cached.tasks);
        }
        if (cached.openedSessions) {
          model.mergeProjectOpenedMarks?.(
            cached.directory,
            cached.openedSessions,
            { source: "cached" },
          );
        }
      }
    }
    for (const cached of toApply) {
      listOwners.get(id)?.seedProject?.(cached);
    }
    const learnedRows = toApply.flatMap((cached) => [
      ...cached.recentSessions,
      ...Object.values(cached.taskSessions ?? {}).flat(),
    ]).map(listedSession);
    if (options?.deferNotify) {
      let changedIds: string[] = [];
      if (learnedRows.length) {
        const changed = sessionFacts.learn(id, learnedRows, "saved");
        rememberSessionOwners(
          id,
          learnedRows.flatMap((record) => {
            const owner = sessionFacts.get(id, record.id)?.owner;
            return owner ? [[record.id, owner] as const] : [];
          }),
        );
        changedIds = changed.map(({ id }) => id);
      }
      queueMicrotask(() => {
        if (stopped || localCaches.get(id)?.principal !== expected) return;
        drainRequestedCacheSessions(id);
        if (changedIds.length) {
          for (const observer of observers) observer.sessions?.(id, changedIds);
        }
        notifyCache(id, "hydrated");
      });
      return;
    }
    if (learnedRows.length) learnSessions(id, learnedRows, "saved");
    notifyCache(id, "hydrated");
  };
  const ensureCachedProject = (
    id: string,
    directory: string,
    options?: { deferNotify?: boolean },
  ) => {
    if (stopped) return;
    const cache = localCaches.get(id);
    const expected = cache?.principal;
    if (!cache || !expected) return;
    const state = cacheAttemptState(id, expected);
    if (!cache.roster) {
      state.pendingDirectories.add(directory);
    }
    const resolved = projectOwner(id).resolve(directory);
    const memoryHit = cache.project(resolved);
    if (memoryHit && memoryHit.directory === resolved) {
      if (
        shouldApplyCachedProject(memoryHit, state.applied, state.appliedTasks)
      ) {
        applyCachedProjects(id, expected, [memoryHit], options);
      }
      return;
    }
    if (state.inFlight.has(resolved) || state.attempted.has(resolved)) return;
    state.inFlight.add(resolved);
    void cache.loadProject(resolved).then((cached) => {
      if (stopped || cache.principal !== expected) return;
      const currentState = cacheAttemptState(id, expected);
      currentState.inFlight.delete(resolved);
      currentState.attempted.add(resolved);
      if (cached) applyCachedProjects(id, expected, [cached]);
    }, () => {
      if (cache.principal !== expected) return;
      cacheAttemptState(id, expected).inFlight.delete(resolved);
    });
  };
  const ensureCachedSession = (
    id: string,
    target: Pick<Selection, "sessionID" | "rootID">,
    options?: { deferNotify?: boolean },
  ) => {
    if (stopped) return;
    const cache = localCaches.get(id);
    const expected = cache?.principal;
    if (!cache || !expected) return;
    const dir = resolveCachedSessionDirectory(id, target);
    if (dir) {
      ensureCachedProject(id, dir, options);
      return;
    }
    let pending = requestedCacheSessions.get(id);
    if (!pending) requestedCacheSessions.set(id, pending = []);
    if (
      !pending.some((item) =>
        item.sessionID === target.sessionID && item.rootID === target.rootID
      )
    ) pending.push({ sessionID: target.sessionID, rootID: target.rootID });
  };
  const localCache = (id: string): LocalCache => {
    let cache = localCaches.get(id);
    if (!cache) {
      cache = new LocalCache(
        sidecars.connection(id).base.origin,
        {
          ...o.localCacheOptions?.(id),
          onTranscript: ({ info }) => {
            if (info) {
              const record = sessionRecord(info);
              learnSessions(id, [record], "transcript");
              if (record.directory) ensureCachedProject(id, record.directory);
            }
          },
        },
      );
      localCaches.set(id, cache);
      followForeground(id);
      if (cache.principal) {
        const expected = cache.principal;
        // The session in the URL is read first; the sidebar follows.
        const active = bootTranscript(id, globalThis.location?.hash);
        if (active) {
          void cache.loadTranscript(active);
          // Its messages may be long gone; its name and owner are not.
          void cache.loadSession(active).then((record) => {
            if (record && cache!.principal === expected) {
              learnSessions(id, [record], "saved");
              if (record.directory) ensureCachedProject(id, record.directory);
            }
          });
        }
        void cache.loadCatalogs().then((loaded) => {
          if (!stopped && loaded.length && cache!.principal === expected) {
            catalogs.hydrateCached(id);
          }
        });
        void cache.loadRoster().then((roster) => {
          if (!stopped) void loadSessions(id, cache!);
          if (stopped || cache!.principal !== expected) return;
          const state = cacheAttemptState(id, expected);
          const requestedDirs = requestedCacheDirectories.get(id);
          requestedCacheDirectories.delete(id);
          const pendingDirs = [...state.pendingDirectories];
          state.pendingDirectories.clear();
          if (!roster) {
            for (const dir of requestedDirs ?? []) ensureCachedProject(id, dir);
            for (const dir of pendingDirs) ensureCachedProject(id, dir);
            drainRequestedCacheSessions(id);
            return;
          }
          if (roster.serverCapabilities && !welcomedServers.has(id)) {
            cachedCapabilities.set(id, roster.serverCapabilities);
            bumpCapabilities();
          }
          if (roster.projectOrder) projectOrder(id).seed(roster.projectOrder);
          if (roster.programs) programs(id).seed?.(roster.programs);
          inbox(id).seed?.({
            projects: roster.projects,
            summaries: roster.summaries,
          });
          notifyCache(id, "hydrated");
          const requestedSess = [...(requestedCacheSessions.get(id) ?? [])];
          const eager = selectEagerCacheDirectories({
            sidecarId: id,
            roster,
            hash: globalThis.location?.hash,
            activeDirectory: visible?.project.sidecarId === id
              ? visible.project.directory
              : undefined,
            requestedDirectories: new Set([
              ...(requestedDirs ?? []),
              ...pendingDirs,
            ]),
            requestedSessions: requestedSess,
            sessionDirectory: (sessionID) =>
              sessionFacts.get(id, sessionID)?.directory,
          });
          const readyInMemory: CachedProject[] = [];
          const toLoad: string[] = [];
          for (const directory of eager) {
            const resolved = projectOwner(id).resolve(directory);
            const memoryHit = cache!.project(resolved);
            if (memoryHit && memoryHit.directory === resolved) {
              if (
                shouldApplyCachedProject(
                  memoryHit,
                  state.applied,
                  state.appliedTasks,
                )
              ) readyInMemory.push(memoryHit);
              continue;
            }
            if (state.inFlight.has(resolved) || state.attempted.has(resolved)) {
              continue;
            }
            state.inFlight.add(resolved);
            toLoad.push(resolved);
          }
          if (readyInMemory.length) {
            applyCachedProjects(id, expected, readyInMemory);
          }
          if (toLoad.length) {
            void Promise.all(
              toLoad.map((directory) => cache!.loadProject(directory)),
            ).then((loaded) => {
              if (stopped || cache!.principal !== expected) return;
              const currentState = cacheAttemptState(id, expected);
              for (const directory of toLoad) {
                currentState.inFlight.delete(directory);
                currentState.attempted.add(directory);
              }
              const present = loaded.filter((item): item is CachedProject =>
                !!item
              );
              if (present.length) applyCachedProjects(id, expected, present);
            }, () => {
              if (cache!.principal !== expected) return;
              const currentState = cacheAttemptState(id, expected);
              for (const directory of toLoad) {
                currentState.inFlight.delete(directory);
              }
            });
          }
          // Prune ONLY session requests whose directory resolved; keep
          // unresolved entries queued until learnSessions resolves them.
          drainRequestedCacheSessions(id);
        });
      }
    }
    return cache;
  };
  const foregroundReleases = new Map<string, () => void>();
  /** Background work follows the selected session, in this order. */
  const warmProjects = (id: string) => {
    const cache = localCaches.get(id);
    const expected = cache?.principal;
    if (!cache || !expected || !cache.roster) return;
    const conn = sidecars.connection(id);
    const state = cacheAttemptState(id, expected);
    const done = new Set<string>();
    for (const dir of state.attempted) {
      const mem = cache.project(dir);
      if (
        !mem ||
        !shouldApplyCachedProject(mem, state.applied, state.appliedTasks)
      ) {
        done.add(dir);
      }
    }
    for (const dir of state.inFlight) done.add(dir);
    const directories = selectWarmProjectDirectories(cache.roster, done);
    if (!directories.length) return;
    void cache.warmProjects(
      directories,
      () => !stopped && !conn.foregroundBusy,
      (cached) => {
        state.attempted.add(cached.directory);
        applyCachedProjects(id, expected, [cached]);
      },
    );
  };
  const warmTranscripts = (id: string) => {
    const conn = sidecars.connection(id);
    warmProjects(id);
    void localCaches.get(id)?.warmTranscripts(() =>
      !stopped && !conn.foregroundBusy
    );
  };
  const followForeground = (id: string) => {
    if (foregroundReleases.has(id)) return;
    foregroundReleases.set(
      id,
      sidecars.connection(id).onForeground?.((busy) => {
        hydrators.get(id)?.setForegroundBusy(busy);
        if (!busy) warmTranscripts(id);
      }) ?? (() => {}),
    );
  };
  const isHistoryPending = (id: string): boolean =>
    (historyPendingByServer.get(id)?.size ?? 0) > 0;
  const hydrator = (id: string): MetadataHydrator => {
    let owner = hydrators.get(id);
    if (!owner) {
      const conn = sidecars.connection(id);
      owner = new MetadataHydrator({
        cache: localCache(id),
        settings: conn.hydrationSettings,
        historyPending: isHistoryPending(id),
        foregroundBusy: conn.foregroundBusy,
        rpc: {
          taskSessions: (taskID, signal) =>
            conn.rpc.call("tasks.sessionsList", { taskID }, {
              signal,
              presentation: "background",
            }),
          projectSessions: (directory, limit, signal) =>
            conn.rpc.call(
              "sessions.list",
              { directory, parentID: null, limit },
              { signal, presentation: "background" },
            ),
          projectTasks: (directory, cursor, limit, signal) =>
            conn.rpc.call(
              "tasks.list",
              { directory, ...(cursor !== undefined ? { cursor } : {}), limit },
              { signal, presentation: "background" },
            ),
        },
        onProjectTasks: (directory, tasks) =>
          inbox(id).mergeProjectTasks?.(directory, tasks),
        onTaskSessions: (_directory, _taskID, sessions) => {
          learnSessions(id, sessions.map(listedSession), "live");
          const top = sessions[0]?.id;
          if (top && !localCache(id).transcript(top)) {
            void localCache(id).loadTranscript(top);
          }
        },
        onProjectSessions: (_directory, sessions) => {
          learnSessions(id, sessions.map(listedSession), "live");
          const top = sessions[0]?.id;
          if (top && !localCache(id).transcript(top)) {
            void localCache(id).loadTranscript(top);
          }
        },
      });
      hydrators.set(id, owner);
    }
    return owner;
  };
  const updateHistoryPending = (id: string, frame: ServerFrame) => {
    const previous = isHistoryPending(id);
    if (
      frame.t === "welcome" ||
      frame.t === "harness" && frame.roster !== undefined
    ) {
      const roster = frame.t === "welcome" ? frame.roster : server(id)?.roster;
      const pending = new Set(
        roster?.instances.filter((item) => item.historyPending).map((
          item,
        ) => item.id) ?? [],
      );
      historyPendingByServer.set(id, pending);
      const active = pending.size > 0;
      localCache(id).setHistoryPending(active);
      hydrators.get(id)?.setHistoryPending(active);
    } else if (frame.t === "harness" && frame.target) {
      const pending = historyPendingByServer.get(id) ?? new Set<string>();
      if (frame.target.historyPending) pending.add(frame.target.id);
      else pending.delete(frame.target.id);
      historyPendingByServer.set(id, pending);
      const active = pending.size > 0;
      localCache(id).setHistoryPending(active);
      hydrators.get(id)?.setHistoryPending(active);
    }
    if (previous && !isHistoryPending(id)) scheduleProjectRetention(id, "all");
  };
  const persistProjectOpenedSessions = (id: string, directory: string) => {
    const model = inboxes.get(id);
    const cache = localCaches.get(id);
    const expected = cache?.principal;
    if (stopped || !model || !cache || !expected) return;
    const owner = projectOwner(id);
    const resolved = owner.resolve(directory);
    if (
      !canPersistProjectOpenedSessions({
        ready: model.state.ready,
        hasLiveScope: model.hasLiveTaskScope
          ? model.hasLiveTaskScope(resolved)
          : true,
      })
    ) return;
    const scopes = new Set([directory, resolved, ...owner.scopes(resolved)]);
    const tasks = (model.projectTasks(resolved) ?? model.state.inbox.tasks)
      .filter((task) => scopes.has(task.directory));
    const openedSessions = projectOpenedSessions({
      scopes,
      tasks,
      entities: model.state.inbox.entities,
      entry: (sessionID) => o.index.getMetadata(id, sessionID),
      record: (sessionID) => sessionFacts.get(id, sessionID),
    });
    const summary = model.state.inbox.summaries?.[resolved];
    void cache.updateProject(resolved, (existing) => {
      if (stopped || cache.principal !== expected) return undefined;
      const current = existing?.openedSessions;
      if (
        current &&
        Object.keys(current).length === Object.keys(openedSessions).length &&
        Object.entries(openedSessions).every(([key, value]) =>
          current[key] === value
        )
      ) return undefined;
      return patchCachedProject(
        resolved,
        existing,
        { openedSessions },
        summary ? projectScopesKey(summary) : resolved,
      );
    }).catch(() => {});
  };
  const persistRoster = (id: string) => {
    const model = inboxes.get(id);
    if (!model?.state.ready && !model?.projectsConfirmed) return;
    const cache = localCaches.get(id);
    if (!cache?.principal) return;
    const projectLocations = id === LOCAL_SIDECAR
      ? (shellLayout.state.layout.projectLocations ??
        cache.roster?.projectLocations)
      : undefined;
    const serverCapabilities = snapshotServerCapabilities(server(id)) ??
      cache.roster?.serverCapabilities;
    void cache.saveRoster({
      projects: model.state.inbox.projects,
      summaries: model.state.inbox.summaries ?? {},
      projectOrder: orders.get(id)?.snapshot() ?? cache.roster?.projectOrder,
      programs: programReplicas.get(id)?.snapshot?.() ??
        cache.roster?.programs,
      ...(projectLocations ? { projectLocations } : {}),
      ...(serverCapabilities ? { serverCapabilities } : {}),
    });
  };
  const syncHydrator = (
    id: string,
    snapshot?: Extract<ServerFrame, { t: "inbox.snapshot" }>,
  ) => {
    const model = inboxes.get(id);
    const conn = sidecars.connection(id);
    if (!model?.state.ready || !conn.principal || !attached(id)) return;
    if (snapshot) {
      // The snapshot carries every task of its view's directory; scheduling
      // must not re-read what was just delivered.
      const summaries = snapshot.inbox.summaries ?? {};
      const covered = resolveSnapshotDeliveredDirectory({
        taskDirectory: snapshot.taskDirectory,
        epoch: snapshot.epoch,
        viewDirectoryEpoch: conn.viewDirectoryEpoch ?? conn.viewEpoch,
        viewDirectory: conn.viewDirectory,
      });
      hydrator(id).deliver(
        summaries,
        deliveredProjectTasks({
          summaries,
          tasks: snapshot.inbox.tasks,
          covered,
        }),
      );
    }
    hydrator(id).sync({
      summaries: model.state.inbox.summaries ?? {},
      tasks: model.state.inbox.tasks,
      currentDirectory: visible?.project.sidecarId === id
        ? visible.project.directory
        : undefined,
      historyPending: isHistoryPending(id),
    });
    // A page without a selected session has no foreground read to wait for.
    if (snapshot) warmTranscripts(id);
  };
  const missingOrder = new Map<string, Set<string>>();
  function projectOrder(id: string) {
    let order = orders.get(id);
    if (!order) {
      orders.set(
        id,
        order = createProjectOrder(factory, {
          connection: () => sidecars.connection(id),
          failed: (cause) =>
            o.reportOperation?.(operationFailure(cause, {
              facts: {
                actionLabel: "Saving project order",
                target: { sidecarId: id },
              },
            })),
        }),
      );
    }
    return order;
  }
  const programReplicas = new Map<string, ReturnType<typeof createPrograms>>();
  const settingOwners = new Map<
    string,
    ReturnType<typeof createProjectSettingChoices>
  >();
  function settingChoices(id: string) {
    let owner = settingOwners.get(id);
    if (!owner) {
      owner = createProjectSettingChoices({
        connection: sidecars.connection(id),
        storage: o.approvalStorage,
        factory,
        settled: (revision) => programs(id).settled(revision),
        failed: (key, cause) =>
          o.reportOperation?.(operationFailure(cause, {
            facts: {
              action: key,
              actionLabel: "Saving settings",
              target: { sidecarId: id },
            },
          })),
      });
      settingOwners.set(id, owner);
    }
    return owner;
  }
  const signingReplicas = new Map<string, Signing>();
  function signing(id: string): Signing {
    const existing = signingReplicas.get(id);
    if (existing) return existing;
    const rpc = () => sidecars.connection(id).rpc;
    const replica = createSigning({
      factory,
      connected: () => attached(id),
      programLabel: (program) =>
        programs(id).programs.find((item) => item.id === program)?.name,
      read: () => rpc().call("signing.state", {}),
      save: (input) => rpc().call("signing.set", input),
      volunteer: (input) => rpc().call("signing.volunteer", input),
      add: (input) => rpc().call("signing.peers.add", input),
      remove: (input) => rpc().call("signing.peers.remove", input),
      accept: (input) => rpc().call("signing.peers.accept", input),
      upsertSshHost: (input) => rpc().call("signing.sshHosts.upsert", input),
      removeSshHost: (input) => rpc().call("signing.sshHosts.remove", input),
    });
    signingReplicas.set(id, replica);
    return replica;
  }
  const targetReplicas = new Map<string, Targets>();
  const pluginReplicas = new Map<string, Plugins>();
  function plugins(id: string): Plugins {
    let owner = pluginReplicas.get(id);
    if (!owner) {
      owner = createPlugins({
        connection: sidecars.connection(id),
        factory,
        storage: o.approvalStorage,
        failed: (cause) =>
          o.reportOperation?.(operationFailure(cause, {
            facts: {
              actionLabel: "Saving plugin setting",
              target: { sidecarId: id },
            },
          })),
      });
      pluginReplicas.set(id, owner);
    }
    return owner;
  }
  const storageUsageOwners = new Map<string, StorageUsageOwner>();
  function storageUsage(id: string): StorageUsageOwner {
    const existing = storageUsageOwners.get(id);
    if (existing) return existing;
    const connection = sidecars.connection(id);
    const owner = createStorageUsage(
      {
        get generation() {
          const value = server(id);
          return JSON.stringify([
            value && connectionGeneration(value),
            connection.principal,
          ]);
        },
        get connected() {
          return connection.connected;
        },
        read: (signal) =>
          connection.rpc.call("storage.usage", {}, {
            signal,
            presentation: "feature-owned",
          }),
        subscribe: (listener) => sidecars.subscribe(listener),
      },
      connection.options.environment?.now ?? Date.now,
      factory,
    );
    storageUsageOwners.set(id, owner);
    return owner;
  }
  function targets(id: string): Targets {
    const existing = targetReplicas.get(id);
    if (existing) return existing;
    const rpc = () => sidecars.connection(id).rpc;
    const replica = createTargets({
      factory,
      connected: () => attached(id),
      scopes: () => targetScopeChoices(programs(id).programs),
      read: () => rpc().call("targets.list", {}),
      discover: (provider, signal) =>
        rpc().call("targets.discover", { provider }, { signal }),
      upsert: (input) => rpc().call("targets.upsert", input),
      remove: (input) => rpc().call("targets.remove", input),
      grant: (input) => rpc().call("targets.grant", input),
      revoke: (input) => rpc().call("targets.revoke", input),
      destroyFork: (input) => rpc().call("targets.fork.destroy", input),
    });
    targetReplicas.set(id, replica);
    return replica;
  }
  function programs(id: string) {
    let replica = programReplicas.get(id);
    if (!replica) {
      programReplicas.set(
        id,
        replica = createPrograms(
          factory,
          o.reportOperation,
          id,
          o.openExecutionSettings &&
            ((target) =>
              o.openExecutionSettings!({ sidecarId: id, ...target })),
          {
            connection: () => sidecars.connection(id),
            order: (frame) => projectOrder(id).receive(frame),
          },
        ),
      );
    }
    return replica;
  }
  const lifetimeClock = factory({ revision: 0 });
  const requestSubscriptions = new Map<string, () => void>();
  const requests = (id: string) => {
    void lifetimeClock.state.revision;
    const owner = sidecars.connection(id).attention;
    if (!requestSubscriptions.has(id)) {
      requestSubscriptions.set(
        id,
        owner.subscribe(() => {
          lifetimeClock.update((s) => {
            s.revision++;
          });
        }),
      );
    }
    return owner;
  };
  const tabContextClock = factory({ keys: {} as Record<string, number> });
  const invalidateTabContext = (cache: { key: string; dirty: boolean }) => {
    if (cache.dirty) return;
    cache.dirty = true;
    tabContextClock.update((state) => {
      state.keys[cache.key] = (state.keys[cache.key] ?? 0) + 1;
    });
  };
  const progressOwners = new Map<string, ReturnType<typeof createProgress>>();
  const taskMapOwners = new Map<
    string,
    {
      sidecarId: string;
      resource: CatalogOwner<readonly import("./tabs.ts").SessionMapSession[]>;
    }
  >();
  const progressOwner = (id: string) => {
    let owner = progressOwners.get(id);
    if (!owner) progressOwners.set(id, owner = createProgress(factory));
    return owner;
  };
  const inboxes = new Map<string, InboxModel>();
  const fileFactOwners = new Map<string, FileFacts>();
  const formsRevisions = new Map<string, number>();
  const fileFacts = (id: string) => {
    let owner = fileFactOwners.get(id);
    if (!owner) {
      owner = createFileFacts(sidecars.connection(id).rpc, undefined, {
        images: sidecars.connection(id).rpc,
        factory,
        diagnostic: (cause) => reportDiagnostic(console.debug, cause),
      });
      fileFactOwners.set(id, owner);
    }
    return owner;
  };
  const approvalModels = new Map<string, ApprovalModel>();
  const projections = new Map<string, AttentionProjection>();
  const projectOwners = new Map<
    string,
    ReturnType<typeof createProjectProjection>
  >();
  const projectReleases = new Map<string, (() => void)[]>();
  const projectRetention = new Map<string, {
    released: Set<string>;
    directories: Set<string>;
    pending: Set<string>;
    baseline: boolean;
    membership: boolean;
    scheduled: boolean;
  }>();
  function scheduleProjectRetention(
    id: string,
    directories: Iterable<string> | "all",
    membership = false,
  ) {
    const state = projectRetention.get(id);
    if (!state || stopped) return;
    if (directories === "all") state.baseline = true;
    else for (const directory of directories) state.pending.add(directory);
    state.membership ||= membership;
    if (state.scheduled) return;
    state.scheduled = true;
    queueMicrotask(function settleProjectRetention() {
      state.scheduled = false;
      if (stopped || projectRetention.get(id) !== state) return;
      const model = inbox(id);
      if (
        !model.state.ready || model.entities.isStale || isHistoryPending(id)
      ) {
        state.baseline = true;
        return;
      }
      const owner = projectOwner(id);
      const current = state.baseline || state.membership
        ? new Set(
          [...retainedProjectDirectories(model.state.inbox)].map((directory) =>
            owner.resolve(directory)
          ),
        )
        : state.directories;
      const removed = current === state.directories
        ? []
        : removedProjects(state.directories, current);
      const dirty = state.baseline
        ? new Set([...owner.directories(), ...current, ...state.pending])
        : new Set([
          ...state.pending,
          ...removed,
          ...(
            current === state.directories
              ? []
              : removedProjects(current, state.directories)
          ),
        ]);
      let changed = false;
      for (const directory of dirty) {
        const resolved = owner.resolve(directory);
        const released =
          !current.has(resolved) && state.released.has(resolved) ||
          projectReleased(owner.row(resolved, Date.now()));
        if (state.released.has(resolved) === released) continue;
        if (released) state.released.add(resolved);
        else state.released.delete(resolved);
        changed = true;
      }
      for (const directory of removed) {
        if (!state.released.has(directory)) {
          state.released.add(directory);
          changed = true;
        }
      }
      state.directories = current;
      state.pending.clear();
      state.baseline = state.membership = false;
      if (changed) {
        for (const observer of observers) observer.projects?.(id);
      }
    });
  }
  const names = new Map<string, number>();
  const projectLabels = new Map<string, Map<string, string>>();
  const nameClock = factory({ keys: {} as Record<string, number> });
  const countName = (name: string, delta: number) => {
    const before = names.get(name) ?? 0;
    const after = before + delta;
    if (after) names.set(name, after);
    else names.delete(name);
    if ((before > 1) !== (after > 1)) {
      nameClock.update((state) => {
        state.keys[name] = (state.keys[name] ?? 0) + 1;
      });
    }
  };
  const labelledRows = new WeakMap<
    ProjectProjectionRow,
    ServerProjectRow
  >();
  const tabModels = new Map<string, ClientTabs>();
  const observers = new Set<FrameObserver>();
  let stopped = false;
  let visible: { project: ProjectSelection; sessions: string[] } | undefined;
  let selected: Selection | undefined, crumbs: string[] = [];
  let historyNeighbors: readonly Selection[] = [];
  const sessionReferences = new Map<string, Map<string, number>>();
  let viewPending = false;
  const coldTaskFetches = new Map<string, Promise<void>>();
  const rowDemands = new Map<"sessions" | "discovered", {
    project: ProjectSelection;
    rows: string[];
    query: string;
  }>();
  const projectDemands = (p: ProjectSelection) =>
    [...rowDemands.values()].filter(({ project }) =>
      project.sidecarId === p.sidecarId && project.directory === p.directory
    );
  const listOwners = new Map<string, ReturnType<typeof createSessionLists>>();
  const listOwner = (id: string) => {
    let owner = listOwners.get(id);
    if (!owner) {
      const connection = sidecars.connection(id);
      listOwners.set(
        id,
        owner = createSessionLists(
          connection.rpc,
          () => connection.viewEpoch,
          factory,
          {
            cached(directory) {
              const cache = localCaches.get(id);
              if (!cache) return undefined;
              const resolved = projectOwner(id).resolve(directory);
              return cache.project(resolved) ?? cache.project(directory);
            },
            save(directory, items) {
              const cache = localCaches.get(id);
              const expected = cache?.principal;
              if (stopped || !cache || !expected) return;
              learnSessions(id, items.map(listedSession), "live");
              const targetDir = projectOwner(id).resolve(directory);
              const summary = inbox(id).state.inbox.summaries?.[targetDir];
              void cache.updateProject(targetDir, (existing) => {
                if (stopped || cache.principal !== expected) return undefined;
                const limit = Math.max(
                  existing?.recentLimit ?? 0,
                  SESSION_LIST_SIZE,
                );
                const recentSessions = mergeCachedProjectSessions(
                  existing?.recentSessions ?? [],
                  targetDir,
                  directory,
                  items,
                  limit,
                );
                const sessionOwners: Record<string, string> = {};
                for (const row of recentSessions) {
                  const owner = o.index.getMetadata(id, row.id)?.owner ??
                    knownSessionOwners.get(id)?.get(row.id);
                  if (owner) sessionOwners[row.id] = owner;
                }
                return patchCachedProject(
                  targetDir,
                  existing,
                  {
                    recentSessions,
                    ...(Object.keys(sessionOwners).length
                      ? { sessionOwners }
                      : {}),
                    ...(summary
                      ? {
                        lastActivity: summary.lastActivity,
                        sessionCount: summary.sessionCount,
                        scopesKey: projectScopesKey(summary),
                      }
                      : {}),
                  },
                  summary ? projectScopesKey(summary) : targetDir,
                );
              }).catch(() => {});
            },
          },
        ),
      );
    }
    return owner;
  };
  const listInputs = (project: ProjectSelection, query = "") => {
    const owner = projectOwner(project.sidecarId);
    const directory = owner.resolve(project.directory);
    const scopes = new Set(owner.scopes(directory));
    // Borrow at most the selected member's native checkout. Keep its admitted
    // sibling rows stable when attention is cleared, without scanning the
    // checkouts of other task members or showing unrelated rows in this task.
    const current = selected?.sidecarId === project.sidecarId
      ? owner.entry(selected.sessionID)
      : undefined;
    const membership = current?.hierarchy?.membership;
    if (
      current && membership?.kind === "assigned" &&
      owner.resolve(membership.taskDirectory) === directory
    ) {
      scopes.add(current.directory);
    }
    return [...scopes].map((directory) => ({ directory, query }));
  };
  const listsFor = (project: ProjectSelection, query = "") =>
    listInputs(project, query).map((input) =>
      listOwner(project.sidecarId).get(input)
    );
  const sendView = () => {
    viewPending = false;
    for (const sidecar of sidecars.state.list) {
      const active = sidecar.id === visible?.project.sidecarId;
      if (active) {
        hydrators.get(sidecar.id)?.setCurrentDirectory(
          visible?.project.directory,
        );
      }
      const demands = active && visible ? projectDemands(visible.project) : [];
      sidecars.connection(sidecar.id).view({
        directory: active ? visible?.project.directory : undefined,
        selected: sidecar.id === selected?.sidecarId
          ? selected.sessionID
          : active
          ? visible?.sessions[0]
          : undefined,
        crumbs: active ? crumbs : [],
        rows: [...new Set(demands.flatMap(({ rows }) => rows))],
        references: [...(sessionReferences.get(sidecar.id)?.keys() ?? [])]
          .sort(),
        historyNeighbors: historyNeighbors.length
          ? historyNeighbors.filter((target) => target.sidecarId === sidecar.id)
            .map((target) => target.sessionID)
          : undefined,
        query: demands.at(-1)?.query,
      });
    }
  };
  const scheduleView = () => {
    if (viewPending || stopped) return;
    viewPending = true;
    queueMicrotask(() => {
      if (!viewPending || stopped) return;
      viewPending = false;
      sendView();
    });
  };
  const fetchColdProjectTasks = (id: string, directory: string) => {
    const owner = projectOwner(id);
    const resolved = owner.resolve(directory);
    if (
      !shouldFetchColdProjectTasks({
        welcomed: welcomedServers.has(id),
        attached: attached(id),
        hasProjectTasks: inbox(id).projectTasks(resolved) !== undefined,
      })
    ) return;
    const fetchKey = `${id}\0${resolved}`;
    if (coldTaskFetches.has(fetchKey)) return;
    const conn = sidecars.connection(id);
    const scopes = [...new Set(owner.scopes(resolved))];
    const targets = scopes.length ? scopes : [resolved];
    const work = (targets.length === 1
      ? conn.rpc.call(
        "tasks.list",
        { directory: targets[0] },
        { presentation: "feature-owned" },
      )
      : Promise.all(
        targets.map((dir) =>
          conn.rpc.call(
            "tasks.list",
            { directory: dir },
            { presentation: "feature-owned" },
          )
        ),
      ).then((pages) => pages.every(Array.isArray) ? pages.flat() : undefined))
      .then(
        (tasks) => {
          if (stopped || !Array.isArray(tasks)) return;
          inbox(id).mergeProjectTasks?.(resolved, tasks);
          notifyCache(id, "hydrated");
          const cache = localCaches.get(id);
          const expected = cache?.principal;
          if (!cache || !expected) return;
          const summary = inbox(id).state.inbox.summaries?.[resolved];
          const taskVersion = summary?.taskVersion;
          const sorted = [...tasks].sort((a, b) =>
            a.order - b.order || a.id.localeCompare(b.id)
          );
          void cache.updateProject(resolved, (existing) => {
            if (stopped || cache.principal !== expected) return undefined;
            return patchCachedProject(
              resolved,
              existing,
              {
                tasks: sorted,
                ...(taskVersion !== undefined
                  ? {
                    taskVersion,
                    tasksPageSize: conn.hydrationSettings.tasksPageSize,
                    tasksComplete: true,
                    tasksCursor: null,
                  }
                  : {}),
              },
              summary ? projectScopesKey(summary) : resolved,
            );
          }).catch(() => {});
        },
        () => {
          // Best-effort fast path; inbox.snapshot and MetadataHydrator remain authoritative.
        },
      ).finally(() => {
        if (coldTaskFetches.get(fetchKey) === work) {
          coldTaskFetches.delete(fetchKey);
        }
      });
    coldTaskFetches.set(fetchKey, work);
  };
  const sentScopes = new Map<string, { payload: string }>();
  const sendScope = (
    id: string,
    value: { directory?: string; sessions: string[] },
  ) => {
    if (!attached(id) || !declares(id, "digests")) return;
    const sent = { payload: JSON.stringify(value) };
    if (sentScopes.get(id)?.payload === sent.payload) return;
    sentScopes.set(id, sent);
    void sidecars.connection(id).rpc.call("digests.scope", value).catch(
      (error) => {
        if (sentScopes.get(id) === sent) sentScopes.delete(id);
        (o.error ?? console.warn)(error);
      },
    );
  };
  const live = () => {
    if (stopped) throw new Error("Server resources are stopped");
  };
  const entry = (id: string, sessionID: string): IndexEntry | undefined =>
    o.index.get(id, sessionID);
  const server = (id: string): SidecarState | undefined =>
    sidecars.state.list.find((s) => s.id === id);
  const connected = (id: string): boolean => server(id)?.status === "connected";
  const attached = (id: string): boolean => {
    const value = server(id);
    return value?.status === "connected" || value?.attaching === true;
  };
  const resolveSessionOwner = (id: string, sessionID?: string) =>
    sessionID
      ? o.index.getMetadata(id, sessionID)?.owner ??
        knownSessionOwners.get(id)?.get(sessionID)
      : undefined;
  const harnessFor = (id: string, sessionID?: string) => {
    void capabilityClock.state.revision;
    const roster = server(id)?.roster;
    const owner = resolveSessionOwner(id, sessionID);
    if (sessionID && !owner && roster && roster.instances.length > 1) return;
    return instance(roster, owner);
  };
  // Use the captured target, except for a legacy welcome with no named roster.
  // Before welcome (when only LocalCache capabilities are present), return
  // undefined so no route-less "host" partition is created prematurely.
  const catalogTarget = (
    id: string,
    sessionID?: string,
  ): string | undefined => {
    const state = server(id);
    const roster = state?.roster;
    return resolveCatalogTarget({
      welcomed: welcomedServers.has(id),
      hasRoster: !!roster,
      hasCapabilities: (state?.capabilities.length ?? 0) > 0,
      rosteredTarget: roster ? harnessFor(id, sessionID)?.id : undefined,
    });
  };
  /** A session needs its transport and its own agent service. Whether the
   * view's index has arrived says nothing about either. */
  const linked = (id: string, sessionID?: string): boolean =>
    (sessionID ? attached(id) : connected(id)) &&
    (server(id)?.roster
        ? harnessFor(id, sessionID)?.status
        : server(id)?.harness) === "connected";
  const declares = (
    id: string,
    capability: CapabilityName,
    sessionID?: string,
  ): boolean => {
    void capabilityClock.state.revision;
    const state = server(id);
    if (
      !welcomedServers.has(id) &&
      !state?.roster &&
      !state?.capabilities.length
    ) {
      if (capability === "catalogs") return false;
      return cachedCapabilityDeclared(
        cachedCapabilities.get(id),
        capability,
        sessionID,
        resolveSessionOwner(id, sessionID),
      );
    }
    return (state?.roster
      ? harnessFor(id, sessionID)?.capabilities
      : state?.capabilities)?.includes(capability) ?? false;
  };
  const advertised = (
    id: string,
    capability: CapabilityName,
    sessionID?: string,
  ): boolean =>
    (sessionID ? linked(id, sessionID) : connected(id)) &&
    declares(id, capability, sessionID);
  const instanceReady = (id: string, target?: string) =>
    target === undefined ? linked(id) : connected(id) &&
      instance(server(id)?.roster, target)?.status === "connected";
  const approvals = (id: string): ApprovalModel => {
    live();
    let model = approvalModels.get(id);
    if (!model) {
      const connection = sidecars.connection(id);
      model = createApprovals(
        connection.rpc,
        (sessionID) => entry(id, sessionID),
        factory,
        (sessionID, cause, retry) =>
          o.reportOperation?.(operationFailure(cause, {
            facts: {
              action: "permission.activity",
              actionLabel: "Loading permission activity",
              target: { sidecarId: id, sessionID },
            },
            recover: {
              label: "Retry",
              run: retry,
            },
          })),
        o.approvalStorage === undefined ? undefined : {
          storage: o.approvalStorage,
          key: `otk.pending-approvals.v1:${connection.base.href}`,
          clientID: connection.requests.clientID,
          principal: () => connection.principal,
          intent: () => connection.rpc.intent(),
          check: connection.requests,
          failed: (sessionID, cause) =>
            o.reportOperation?.(operationFailure(cause, {
              facts: {
                action: "permission.auto",
                actionLabel: "Saving auto-approve",
                target: { sidecarId: id, sessionID },
              },
            })),
        },
      );
      approvalModels.set(id, model);
    }
    return model;
  };
  const projection = (id: string): AttentionProjection => {
    let owner = projections.get(id);
    if (!owner) {
      owner = createAttentionProjection({
        entry: (sessionID) => entry(id, sessionID),
        ids: () => o.index.ids(id),
        entity: (sessionID) =>
          inbox(id).entities.isStale
            ? undefined
            : inbox(id).entities.get(entityKey("session", sessionID)),
        factory,
      });
      projections.set(id, owner);
      owner.subscribe((changes) => {
        requests(id).observePermissionScopes(
          changes,
          (session) => entry(id, session),
        );
      });
    }
    return owner;
  };
  const nameWriters = new Map<
    string,
    ReturnType<typeof createProjectNameWrites>
  >();
  const nameWriter = (id: string) => {
    let result = nameWriters.get(id);
    if (!result) {
      nameWriters.set(
        id,
        result = createProjectNameWrites({
          factory,
          connection: () => sidecars.connection(id),
          failed: (cause) =>
            o.reportOperation?.(operationFailure(cause, {
              facts: {
                actionLabel: "Renaming project",
                target: { sidecarId: id },
              },
            })),
        }),
      );
    }
    return result;
  };
  const projectOwner = (id: string) => {
    let owner = projectOwners.get(id);
    if (owner) return owner;
    const counted = new Map<string, string>();
    projectLabels.set(id, counted);
    owner = createProjectProjection({
      factory,
      requestedName: (directory, published) =>
        nameWriter(id).name(directory, published),
      labelChanged(directory, label) {
        const before = counted.get(directory);
        if (label === before) return;
        if (before !== undefined) countName(before, -1);
        if (label === undefined) counted.delete(directory);
        else {
          counted.set(directory, label);
          countName(label, 1);
        }
      },
      inbox: () => inbox(id).state.inbox,
      inboxReady: () => inbox(id).projectsConfirmed ?? inbox(id).state.ready,
      entities: () => inbox(id).entities,
      entry: (sessionID) => o.index.getMetadata(id, sessionID),
    });
    projectOwners.set(id, owner);
    projectRetention.set(id, {
      released: new Set(),
      directories: new Set(),
      pending: new Set(),
      baseline: true,
      membership: true,
      scheduled: false,
    });
    owner.inbox(inbox(id).state.inbox);
    owner.update(o.index.ids(id));
    projectReleases.set(id, [
      projection(id).subscribe((changes) =>
        owner!.update(changes.changes.map((c) => c.id))
      ),
      inbox(id).observeChanges((changes) => {
        const dirtied = owner!.inbox(inbox(id).state.inbox, changes);
        if (changes.baseline || changes.entities) {
          owner!.entities(changes.baseline ? "all" : changes.entities!);
        }
        const prefix = entityKey("project", "");
        scheduleProjectRetention(
          id,
          changes.baseline ? "all" : [
            ...new Set([
              ...changes.projects,
              ...dirtied,
              ...(changes.entities ?? []).filter((key) =>
                key.startsWith(prefix)
              )
                .map((key) => key.slice(prefix.length)),
            ]),
          ],
          changes.baseline || changes.projects.length > 0 ||
            dirtied.length > 0 || changes.tasks || changes.discovery,
        );
      }),
      inbox(id).entities.observeChanges(function projectEntitiesChanged(keys) {
        owner!.entities(keys);
        if (keys === "all") {
          scheduleProjectRetention(id, "all");
          return;
        }
        const prefix = entityKey("project", "");
        const affected = keys.filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length));
        if (affected.length) scheduleProjectRetention(id, affected);
      }),
    ]);
    scheduleProjectRetention(id, "all");
    return owner;
  };
  const entries = (): MergedEntry[] =>
    sidecars.state.list.flatMap((s) => [...o.index.partition(s.id)]);
  const pendingEntityFreshness = new Set<string>();
  const draftOverlays = new Map<string, ReadonlyMap<string, number>>();
  const draftSessionsByProject = new Map<
    string,
    ReadonlyMap<string, readonly string[]>
  >();
  const draftPendingByProject = new Map<
    string,
    ReadonlyMap<string, readonly PendingDraftLocation[]>
  >();
  const recomputeDraftOverlay = (
    id: string,
    context?: EntityOverlayContext,
  ): readonly string[] => {
    if (stopped || !o.draftAttention) return [];
    const model = inboxes.get(id);
    const snapshot = context?.inbox ?? model?.state.inbox;
    const directoryIndex = createProjectDirectoryIndex(
      snapshot?.summaries ?? {},
    );
    const unsentKeys = o.draftAttention.unsentKeys(id);
    o.draftAttention.pruneLocations?.(id, unsentKeys);
    const next = computeUnsentDraftOverlay({
      sidecarId: id,
      unsentKeys,
      entry: (sessionID) => o.index.getMetadata(id, sessionID),
      baseEntities: snapshot?.entities,
      tasks: context?.tasks ?? model?.allTasks?.() ?? snapshot?.tasks ?? [],
      summaries: snapshot?.summaries,
      resolveDirectory: (dir, repoID) => directoryIndex.resolve(dir, repoID),
      projectProgram: (dir) => {
        const order = projectOrder(id);
        const replica = programs(id);
        if (!order.hasData || !(replica.hasData ?? replica.ready)) return;
        const slot = order.slot(dir) ??
          order.slot(directoryIndex.resolve(dir));
        return slot && replica.member(slot.id)?.id || OTHER_PROGRAM_ID;
      },
      location: o.draftAttention.location,
      rememberLocation: o.draftAttention.rememberLocation,
      pendingDrafts: o.draftAttention.pendingDrafts?.(),
    });
    const changed = diffOverlayKeys(draftOverlays.get(id), next.counts);
    draftOverlays.set(id, next.counts);
    draftSessionsByProject.set(id, next.byProject);
    draftPendingByProject.set(id, next.pendingByProject);
    return changed;
  };
  const syncDraftOverlay = (
    id: string,
    origin: EntityTransition["origin"] = "live",
  ) => {
    const changed = recomputeDraftOverlay(id);
    const model = inboxes.get(id);
    if (model && changed.length) {
      model.entities.observe(changed, origin);
    }
  };
  const inbox = (id: string): InboxModel => {
    live();
    let model = inboxes.get(id);
    if (!model) {
      model = createInbox(
        sidecars.connection(id).rpc,
        factory,
        o.error,
        () => {
          const conn = sidecars.connection(id);
          return conn.viewDirectoryEpoch ?? conn.viewEpoch;
        },
        () => attached(id),
        () =>
          visible?.project.sidecarId === id
            ? visible.project.directory
            : undefined,
        () => sidecars.connection(id).viewEpoch,
        {
          counts: () => draftOverlays.get(id),
          recompute: (context) => recomputeDraftOverlay(id, context),
        },
      );
      inboxes.set(id, model);
      const current = model;
      current.entities.stale(!attached(id));
      syncDraftOverlay(id, "historical");
      current.observeChanges((changes) => {
        if (changes.projectAdmitted) persistRoster(id);
        if (changes.baseline || changes.entities) {
          if (attached(id)) {
            pendingEntityFreshness.delete(id);
            current.entities.stale(false);
          } else {
            pendingEntityFreshness.add(id);
            current.entities.stale(true);
          }
        }
        for (const cache of tabInputs.values()) {
          if (cache.server !== id) continue;
          if (changes.sessions.some((key) => cache.dependencies.has(key))) {
            invalidateTabContext(cache);
          }
          if (
            (changes.tasks || changes.baseline) &&
            cache.taskSignature !==
              hierarchyTaskSignature(
                current.state.inbox.tasks,
                cache.dependencies,
              )
          ) {
            invalidateTabContext(cache);
          }
        }
        const prefix = entityKey("session", "");
        const entitySessions = changes.entities?.filter((key) =>
          key.startsWith(prefix)
        ).map((key) => key.slice(prefix.length)) ?? [];
        if (
          visible?.project.sidecarId === id &&
          (entitySessions.length > 0 || (changes.openedEchoes?.length ?? 0) > 0)
        ) {
          persistProjectOpenedSessions(id, visible.project.directory);
        }
        const owner = projections.get(id);
        if (!owner) {
          return;
        }
        owner.update(entitySessions, changes.baseline, changes.admitted);
        if (changes.settlements) {
          owner.settled(changes.settlements);
        }
      });
    }
    return model;
  };
  const taskIntents = new Map<string, ReturnType<typeof createTaskIntents>>();
  const taskWriter = (id: string) => {
    let owner = taskIntents.get(id);
    if (!owner) {
      owner = createTaskIntents({
        factory,
        connection: () => sidecars.connection(id),
        failed: (cause) =>
          o.reportOperation?.(operationFailure(cause, {
            facts: {
              actionLabel: "Saving task changes",
              target: { sidecarId: id },
            },
          })),
      });
      taskIntents.set(id, owner);
    }
    return owner;
  };
  const hierarchyTaskSignature = (
    tasks: readonly import("@otk/protocol").TaskRecord[],
    keys: ReadonlySet<string>,
  ) =>
    JSON.stringify(
      tasks.filter((task) => task.sessions.some((id) => keys.has(id))),
    );
  const tabInputs = new Map<string, {
    key: string;
    server: string;
    base: TabInput;
    dependencies: ReadonlySet<string>;
    dirty: boolean;
    taskSignature: string;
    tasks: TabInput["inbox"]["tasks"];
    value: TabInput;
  }>();
  const tabInput = (p: ProjectSelection): TabInput => {
    const owner = projectOwner(p.sidecarId), base = owner.input(p.directory);
    const key = JSON.stringify([p.sidecarId, base.directory]);
    void tabContextClock.state.keys[key];
    const tasks = () =>
      inbox(p.sidecarId).projectTasks(base.directory) ??
        base.inbox.tasks;
    const currentTasks = tasks();
    const previous = tabInputs.get(key);
    if (
      previous?.base === base &&
      previous.tasks === currentTasks && !previous.dirty
    ) {
      return previous.value;
    }
    const context = new Map(base.entries.map((entry) => [entry.id, entry]));
    const dependencies = new Set(context.keys());
    const descendants = new Set(dependencies);
    for (const id of descendants) {
      for (const child of o.index.children(p.sidecarId, id)) {
        if (!descendants.has(child)) {
          descendants.add(child);
          dependencies.add(child);
        }
      }
    }
    const acquire = () => {
      for (const id of dependencies) {
        const entry = owner.entry(id);
        if (!entry) continue;
        context.set(id, entry);
        if (entry.parentID) dependencies.add(entry.parentID);
        if (entry.hierarchy?.rootID) dependencies.add(entry.hierarchy.rootID);
      }
    };
    acquire();
    for (const task of currentTasks) {
      if (
        (base.directories ?? [base.directory]).includes(task.directory)
      ) {
        for (const id of task.sessions) dependencies.add(id);
      }
    }
    acquire();
    const value: TabInput = {
      version: base.version,
      get connected() {
        return linked(p.sidecarId);
      },
      directory: base.directory,
      directories: base.directories,
      get discoveredDirectories() {
        return base.discoveredDirectories;
      },
      context: [...context.values()],
      get membershipPending() {
        return inbox(p.sidecarId).projectTasks(base.directory) === undefined;
      },
      get entries() {
        return base.entries;
      },
      get inbox() {
        const current = base.inbox, values = tasks();
        return current.tasks === values
          ? current
          : { ...current, tasks: values };
      },
      get taskActivity() {
        return base.taskActivity;
      },
      get entities() {
        return base.entities;
      },
    };
    tabInputs.set(key, {
      key,
      server: p.sidecarId,
      base,
      dependencies,
      dirty: false,
      taskSignature: hierarchyTaskSignature(tasks(), dependencies),
      tasks: currentTasks,
      value,
    });
    return value;
  };
  let taskNavigation: import("./task-navigation.ts").TaskNavigation | undefined;
  const tabs = (p: ProjectSelection): ClientTabs => {
    live();
    p = { ...p, directory: projectOwner(p.sidecarId).resolve(p.directory) };
    const key = `${p.sidecarId}/${p.directory}`;
    let model = tabModels.get(key);
    if (!model) {
      const route = () => {
        const live = taskNavigation?.follow();
        return live?.sidecarId === p.sidecarId && live.directory === p.directory
          ? live
          : undefined;
      };
      model = createTabs(inbox(p.sidecarId).promote, factory, {
        input: () => tabInput(p),
        opened: () => inbox(p.sidecarId).openedMarks(p.directory),
        rememberedStorage: {
          storage: o.layoutStorage?.chrome?.area ?? null,
          key: `otk:task-remembered:v1:${p.sidecarId}:${p.directory}`,
        },
        ...(taskNavigation && {
          navigation: route,
          taskNavigation: (path) => route() && taskNavigation?.current(path),
        }),
        title: (sessionID) => api.sessionTitle?.(p.sidecarId, sessionID),
        session: (sessionID) =>
          sidecars.connection(p.sidecarId).rpc.call("session.get", {
            sessionID,
          }),
      });
      model.update(tabInput(p));
      tabModels.set(key, model);
    }
    return model;
  };
  const sessionCollection = createServerSessionRows({
    preview: (p, entries, tasks, roster) =>
      previewTaskMembership(
        taskWriter(p.sidecarId).choices(),
        entries,
        tasks,
        roster,
      ),
    listOwner,
    listsFor,
    tabInput,
    tabs,
    inbox,
    projectOwner,
    selection: () => selected,
    visible: () => visible,
    crumbs: () => crumbs,
    rows: () => rowDemands.get("sessions"),
  });
  const catalogs = createServerCatalogs({
    factory,
    index: o.index,
    error: o.error,
    reportOperation: o.reportOperation,
    pageReady: o.pageReady,
    server,
    connection: (id) => sidecars.connection(id),
    catalogTarget,
    declares,
    localCache,
    visibleProject: () => visible?.project,
    selection: () => selected,
  });
  const { receive: receiveProviders, ...providerPorts } = createServerProviders(
    {
      factory,
      reportOperation: o.reportOperation,
      server,
      connection: (id) => sidecars.connection(id),
      connected,
      linked,
      declares,
      harnessFor,
      programs,
    },
  );
  const receive = (id: string, frame: ServerFrame): boolean => {
    if (stopped) return false;
    if (frame.t === "adapters") {
      const items = frame.items;
      adapters.update(function replace(draft) {
        draft.servers[id] = items;
      });
    } else if (frame.t === "welcome") {
      sentScopes.delete(id);
      adapters.update(function reset(draft) {
        delete draft.servers[id];
      });
    }
    if (frame.t === "signing" || frame.t === "welcome") {
      signing(id).receive(frame);
    }
    if (frame.t === "targets" || frame.t === "welcome") {
      targets(id).receive(frame);
    }
    if (
      frame.t === "plugins.snapshot" || frame.t === "plugins.controls" ||
      frame.t === "plugins.data" ||
      frame.t === "welcome"
    ) {
      plugins(id).receive(frame);
    }
    if (id === LOCAL_SIDECAR && frame.t === "prefs") {
      shellLayout.receive(frame);
      persistRoster(id);
    }
    receiveProviders(id, frame);
    if (
      frame.t === "programs" || frame.t === "welcome" ||
      frame.t === "execution.conflict"
    ) {
      programs(id).receive(frame);
      if (frame.t === "programs") syncDraftOverlay(id, "historical");
    }
    if (frame.t === "projects.order" || frame.t === "welcome") {
      projectOrder(id).receive(frame);
      if (frame.t === "projects.order") syncDraftOverlay(id, "historical");
    }
    approvals(id).receive(frame);
    if (frame.t === "welcome") {
      formsRevisions.delete(id);
      fileFactOwners.get(id)?.reconnect();
    }
    if (frame.t === "file.roots.changed") {
      fileFactOwners.get(id)?.invalidateRoots();
    }
    if (
      frame.t === "forms.pending" &&
      shouldApplyFormsPendingRevision(formsRevisions.get(id), frame.revision)
    ) {
      if (frame.revision !== undefined) formsRevisions.set(id, frame.revision);
      requests(id).replace("form", frame.requests);
    }
    if (frame.t === "content") requests(id).receive(frame.event);
    let accepted = true;
    // Before the transcript owner sees it, so Send never lags the messages.
    const delivered = deliveredSession(frame);
    if (delivered) learnSessions(id, [delivered], "live");
    const replica = inbox(id);
    const taskProjection = frame.t === "request.result" && frame.outcome.ok
      ? frame.outcome.taskProjection
      : undefined;
    const taskFamiliesPainted = taskProjection &&
      replica.taskProjection(taskProjection.inbox) &&
      o.index.taskFamilies(id, taskProjection.index);
    const indexFrame = frame.t === "index.snapshot" ||
      frame.t === "index.patch";
    if (indexFrame) {
      accepted = o.index.receive(id, frame);
      if (!accepted) sidecars.connection(id).send({ t: "resnapshot" });
    }
    if (indexFrame && accepted) {
      for (const sessionID of o.index.changes(id)?.deleted ?? []) {
        forgetSession(id, sessionID);
      }
    }
    if (indexFrame && accepted || taskFamiliesPainted) {
      projectIndex(id, frame.t === "index.snapshot");
      syncDraftOverlay(id, "historical");
    }
    let principalSwitched = false;
    if (frame.t === "welcome") {
      welcomedServers.add(id);
      bumpCapabilities();
      const cache = localCache(id);
      principalSwitched = cache.setPrincipal(frame.requests.principal);
      if (principalSwitched) {
        cachedCapabilities.delete(id);
        knownSessionOwners.delete(id);
        sessionFacts.clear(id);
        hydratedCacheProjects.delete(id);
        requestedCacheDirectories.delete(id);
        requestedCacheSessions.delete(id);
        projectOrder(id).clearSeed?.();
        programs(id).clearSeed?.();
        listOwners.get(id)?.clearSeed?.();
        hydrators.get(id)?.reset();
        void loadSessions(id, cache);
        const switchedPrincipal = frame.requests.principal;
        void cache.loadCatalogs().then((loaded) => {
          if (
            !stopped && loaded.length && cache.principal === switchedPrincipal
          ) {
            catalogs.hydrateCached(id);
          }
        });
      }
      updateHistoryPending(id, frame);
      hydrators.get(id)?.setSettings(
        resolveHydrationSettings(frame.hydrationSettings),
      );
      o.index.resetHierarchyVersion(id);
      projections.get(id)?.reset();
      pendingEntityFreshness.delete(id);
      replica.entities.stale(true);
    }
    if (frame.t === "harness") {
      updateHistoryPending(id, frame);
      persistRoster(id);
      if (frame.target?.status === "connected") {
        hydrators.get(id)?.clearAuthBlock();
        listOwners.get(id)?.clearAuthBlock();
      }
    }
    if (frame.t === "approvals" || frame.t === "harness") projection(id);
    replica.receive(frame);
    if (frame.t === "inbox.snapshot") projectOwner(id);
    if (principalSwitched) {
      inbox(id).clearSeed?.();
      notifyCache(id, "cleared");
    }
    if (frame.t === "inbox.snapshot") {
      taskWriter(id).restore();
      nameWriter(id).restore();
    }
    if (
      frame.t === "inbox.snapshot" || frame.t === "inbox.summaries" ||
      frame.t === "projects.order" || frame.t === "programs" ||
      inboxPatchChangesRoster(frame)
    ) {
      persistRoster(id);
      if (frame.t === "inbox.snapshot") {
        if (visible?.project.sidecarId === id) {
          persistProjectOpenedSessions(id, visible.project.directory);
        }
        syncHydrator(id, frame);
      } else if (frame.t === "inbox.summaries") syncHydrator(id);
    }
    if (o.approvalStorage !== undefined) settingChoices(id).receive(frame);
    if (frame.t === "digest.progress") {
      progressOwner(id).snapshot(frame.values);
    }
    catalogs.receive(id, frame);
    if (frame.t === "sessions.changed") {
      for (
        const directory of projectOwner(id).scopes(
          projectOwner(id).resolve(frame.directory),
        )
      ) listOwners.get(id)?.receive({ ...frame, directory });
    } else listOwners.get(id)?.receive(frame);
    if (frame.t === "welcome" || frame.t === "bootstrap.complete") {
      listOwners.get(id)?.refresh(frame.t === "welcome");
    }
    if (frame.t === "welcome" && visible?.project.sidecarId === id) {
      sendScope(id, {
        directory: visible.project.directory,
        sessions: visible.sessions,
      });
    }
    for (const observer of observers) observer.frame?.(id, frame, accepted);
    return accepted;
  };
  function forgetSession(id: string, sessionID: string) {
    sessionFacts.forget(id, sessionID);
    void localCaches.get(id)?.deleteSession(sessionID);
  }
  /** Leaving the index's view forgets nothing, and a tombstone is recorded.
   * Only a session its server removed is forgotten. */
  function learnIndexed(id: string, sessionIDs: readonly string[]) {
    const records: SessionRecord[] = [];
    for (const sessionID of sessionIDs) {
      const row = o.index.get(id, sessionID);
      if (row) records.push(indexedSession(row));
    }
    learnSessions(id, records, "live");
  }
  function projectIndex(id: string, baseline: boolean) {
    const changes = o.index.changes(id)!;
    if (!baseline && !changes.ids.length && !changes.structural) return;
    if (baseline) {
      rememberSessionOwners(
        id,
        [...o.index.partition(id)].flatMap((row) =>
          row.owner ? [[row.id, row.owner] as const] : []
        ),
      );
    } else if (changes.metadata.length) {
      rememberSessionOwners(
        id,
        changes.metadata.flatMap((sessionID) => {
          const owner = o.index.getMetadata(id, sessionID)?.owner;
          return owner ? [[sessionID, owner] as const] : [];
        }),
      );
    }
    learnIndexed(
      id,
      baseline ? [...o.index.partition(id)].map(({ id }) => id) : changes.ids,
    );
    requests(id).retireSessions((session) =>
      !!o.index.get(id, session)?.deleted
    );
    projection(id).update(
      o.index.changes(id)!.ids,
      baseline,
    );
    projectOwners.get(id)?.update(o.index.changes(id)!.metadata);
    for (const cache of tabInputs.values()) {
      if (
        cache.server === id &&
        o.index.changes(id)!.metadata.some((key) =>
          cache.dependencies.has(key) ||
          cache.dependencies.has(
            o.index.getMetadata(id, key)?.parentID ?? "",
          )
        )
      ) {
        invalidateTabContext(cache);
      }
    }
    if (o.index.changes(id)!.metadata.length) {
      if (
        selected?.sidecarId === id &&
        o.index.changes(id)!.metadata.includes(selected.sessionID)
      ) catalogs.bindVisibleCatalog();
    }
  }
  const sidecars = o.sidecars(
    receive,
    (id, target) => programs(id).profile(target),
  );
  const hydrateConfiguredCaches = () => {
    if (stopped) return;
    for (const s of sidecars.state.list) {
      if (!localCaches.has(s.id)) localCache(s.id);
    }
  };
  hydrateConfiguredCaches();
  const stopLinks = sidecars.subscribe(() => {
    hydrateConfiguredCaches();
    for (const id of sentScopes.keys()) {
      if (!attached(id)) sentScopes.delete(id);
    }
    // Reconnection alone cannot revive old evidence. An accepted publication
    // that preceded attachment can make the replica fresh as soon as it attaches.
    for (const [id, model] of inboxes) {
      if (!attached(id)) model.entities.stale(true);
      else if (pendingEntityFreshness.delete(id)) model.entities.stale(false);
    }
    for (const id of projections.keys()) projection(id);
  });
  function projectExecutionID({ sidecarId, directory }: ProjectSelection) {
    const replica = programs(sidecarId);
    const id = projectOrder(sidecarId).slot(directory)?.id;
    return id && replica.containerSettings?.livePlacement &&
        replica.effective(id)
      ? id
      : undefined;
  }
  const api: ServerResources = {
    projectReleased({ sidecarId, sessionID }) {
      const session = o.index.getMetadata(sidecarId, sessionID);
      if (!session) return false;
      const directory = projectOwner(sidecarId).resolve(
        session.directory,
        session.projectID,
      );
      return projectRetention.get(sidecarId)?.released.has(directory) ?? false;
    },
    adapterSettings,
    pendingAdapter,
    setAdapterSetting: setAdapter,
    projectProgram({ sidecarId, directory }) {
      const order = projectOrder(sidecarId);
      const replica = programs(sidecarId);
      if (!order.hasData || !(replica.hasData ?? replica.ready)) return;
      const slot = order.slot(directory) ??
        order.slot(projectOwner(sidecarId).resolve(directory));
      return slot && replica.member(slot.id)?.id || OTHER_PROGRAM_ID;
    },
    projectExecutionTarget({ sidecarId, directory }) {
      const id = projectOrder(sidecarId).slot(directory)?.id;
      const replica = programs(sidecarId);
      return id
        ? replica.effective(id)
        : replica.execution({ kind: "other", id: "other" });
    },
    executionOwner(sidecarId, entry, directory) {
      const checkout = entry?.directory || directory;
      return executionIndicator(
        server(sidecarId),
        programs(sidecarId),
        entry,
        checkout ? projectOrder(sidecarId).slot(checkout)?.id : undefined,
      );
    },
    signing,
    targets,
    plugins,
    storageUsage,
    projectSigning({ sidecarId, directory, projectID: expected }) {
      const order = projectOrder(sidecarId);
      const liveID = () => order.slot(directory)?.id;
      const id = liveID();
      const replica = signing(sidecarId);
      if (replica.settings && id && (!expected || id === expected)) {
        return bindProjectSigning(replica, id, liveID);
      }
    },
    projectExecution({ sidecarId, directory, label, projectID: expected }) {
      const replica = programs(sidecarId);
      const order = projectOrder(sidecarId);
      const liveID = () => order.slot(directory)?.id;
      const projectID = projectExecutionID({ sidecarId, directory });
      if (!projectID || expected && projectID !== expected) return;
      return createExecutionEditor({
        factory,
        projectID,
        name: label,
        programs: replica,
        liveID,
        connected: () =>
          attached(sidecarId) &&
          replica.containerSettings?.livePlacement === true,
        showStatus: () =>
          (server(sidecarId)?.roster?.instances.length ?? 0) > 1,
        save: (value) => api.setExecution(sidecarId, value),
      });
    },
    canOpenProjectSettings(target) {
      return !!projectExecutionID(target) ||
        !!server(target.sidecarId)?.capabilities.includes("projectEdit");
    },
    openProjectSettings(target, reportOperation) {
      const { sidecarId, directory, nativeProjectID } = target;
      const order = projectOrder(sidecarId);
      const replica = programs(sidecarId);
      const projectID = target.projectID ?? order.slot(directory)?.id;
      const captured = { ...target, projectID };
      const execution = api.projectExecution(captured);
      const signing = api.projectSigning(captured);
      const connection = sidecars.connection(sidecarId);
      const active = () =>
        !stopped && !!server(sidecarId) &&
        sidecars.connection(sidecarId) === connection;
      const policy = approvals(sidecarId);
      const native = createNativeProjectSettings({
        target: { directory, projectID: nativeProjectID },
        sidecarId,
        reportOperation,
        factory,
        route() {
          const liveID = order.slot(directory)?.id;
          if (projectID && liveID && liveID !== projectID) {
            return { kind: "retargeted", availability: "retargeted" };
          }
          const state = server(sidecarId);
          const placed = !!execution ||
            replica.containerSettings?.livePlacement;
          const effective = liveID
            ? replica.effective(liveID)
            : replica.execution({ kind: "other", id: "other" });
          if (placed && (projectID && !liveID || liveID && !effective)) {
            return { kind: "unresolved", availability: "unavailable" };
          }
          return nativeProjectRoute(
            {
              connected: active() && connected(sidecarId),
              roster: state?.roster,
              capabilities: state?.capabilities ?? [],
              legacyReady: state?.harness === "connected",
            },
            effective,
            replica.profile(effective?.targetProfile),
          );
        },
        connectionVersion: () => server(sidecarId)?.connectionVersion ?? 0,
        policyRevision: () => policy.state.snapshot.projectRevision,
        acquire: (instance) =>
          catalogs.directoryOwner(sidecarId, instance)
            .acquire(directory, { inline: true }),
        async read(route, signal) {
          const snapshot = await connection.rpc.call("project.settings", {
            directory,
          }, { signal, presentation: "background" });
          if (
            !snapshot.projectID || snapshot.projectID === "global" ||
            !route.permissions
          ) return snapshot;
          const { enabled } = await policy.project(snapshot, signal);
          return {
            ...snapshot,
            fields: [...snapshot.fields, "autoAccept"],
            values: { ...snapshot.values, autoAccept: enabled ? "on" : "off" },
          };
        },
        watch(listener) {
          const stopConnection = sidecars.subscribe(listener);
          const stopApproval = policy.subscribe(listener);
          const stopFrames = api.observe({
            frame(id, frame) {
              if (
                id === sidecarId &&
                (frame.t === "programs" || frame.t === "projects.order")
              ) {
                listener();
              }
            },
          });
          return () => {
            stopApproval();
            stopConnection();
            stopFrames();
          };
        },
        async update(
          target,
          { autoAccept, ...patch },
          { autoAccept: previous, ...expected },
        ) {
          if (!active()) throw new Error("The project server changed");
          if (projectID && order.slot(directory)?.id !== projectID) {
            throw new Error("The project changed. Reopen Project settings.");
          }
          if (o.approvalStorage !== undefined) {
            const policy = autoAccept === undefined ? undefined : {
              ...target,
              enabled: autoAccept === "on",
              expected: previous === "on",
            };
            const choices = settingChoices(sidecarId);
            if (Object.keys(patch).length) {
              await choices.save({
                method: "project.update",
                params: { ...target, patch, expected },
                followingPolicy: policy,
              });
            } else if (policy) {
              await choices.save({
                method: "permission.project.set",
                params: policy,
              });
            }
            return;
          }
          if (Object.keys(patch).length) {
            const params = {
              ...target,
              patch,
              expected,
            };
            await connection.rpc.call("project.update", params);
          }
          if (autoAccept !== undefined) {
            if (!active()) throw new Error("The project server changed");
            await policy.setProject(
              target,
              autoAccept === "on",
              previous === "on",
            );
          }
        },
      });
      return { execution, native, signing, dispose: native.dispose };
    },
    progress: (id, directory) =>
      scopedProgressDisplay(progressOwner(id), directory, "Indexing sessions"),
    ownsFailure: (cause) =>
      sidecars.state.list.some((server) =>
        sidecars.connection(server.id).rpc.ownsFailure(cause)
      ),
    sidecars,
    scope(project, sessions = [], selection, nextCrumbs = []) {
      if (
        visible?.project.sidecarId === project?.sidecarId &&
        visible?.project.directory === project?.directory &&
        JSON.stringify(visible?.sessions) === JSON.stringify(sessions) &&
        selected?.sidecarId === selection?.sidecarId &&
        selected?.sessionID === selection?.sessionID &&
        JSON.stringify(crumbs) === JSON.stringify(nextCrumbs)
      ) return;
      if (visible && visible.project.sidecarId !== project?.sidecarId) {
        sendScope(visible.project.sidecarId, { sessions: [] });
      }
      if (
        project &&
        (visible?.project.directory !== project.directory ||
          visible.project.sidecarId !== project.sidecarId)
      ) {
        progressOwner(project.sidecarId).reset(project.directory);
      }
      visible = project && { project, sessions: [...new Set(sessions)] };
      selected = selection;
      crumbs = nextCrumbs;
      sendView();
      catalogs.bindVisibleCatalog();
      if (project) {
        ensureCachedProject(project.sidecarId, project.directory);
        fetchColdProjectTasks(project.sidecarId, project.directory);
        listOwner(project.sidecarId).activate(listInputs(project));
      }
      if (visible) {
        sendScope(visible.project.sidecarId, {
          directory: visible.project.directory,
          sessions: visible.sessions,
        });
      }
    },
    historyNeighbors(neighbors) {
      if (JSON.stringify(neighbors) === JSON.stringify(historyNeighbors)) {
        return;
      }
      historyNeighbors = neighbors;
      scheduleView();
    },
    retainSessionReference(sidecarId, sessionID) {
      let ids = sessionReferences.get(sidecarId);
      if (!ids) sessionReferences.set(sidecarId, ids = new Map());
      const refs = ids;
      const count = refs.get(sessionID) ?? 0;
      refs.set(sessionID, count + 1);
      if (!count) scheduleView();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const next = (refs.get(sessionID) ?? 1) - 1;
        if (next > 0) refs.set(sessionID, next);
        else {
          refs.delete(sessionID);
          if (!refs.size && sessionReferences.get(sidecarId) === refs) {
            sessionReferences.delete(sidecarId);
          }
          scheduleView();
        }
      };
    },
    visibleRows(project, rows, query = "", surface = "sessions") {
      const next = {
        project,
        rows: [...rows].filter((id) => !id.startsWith("heading:")),
        query,
      };
      if (JSON.stringify(next) === JSON.stringify(rowDemands.get(surface))) {
        return;
      }
      if (!next.rows.length && !rowDemands.has(surface)) return;
      if (next.rows.length) rowDemands.set(surface, next);
      else rowDemands.delete(surface);
      scheduleView();
      listOwner(project.sidecarId).activate([
        ...listInputs(project, query),
        ...projectDemands(project).flatMap((demand) =>
          listInputs(project, demand.query)
        ),
      ]);
      for (const list of listsFor(project, query)) {
        listOwner(project.sidecarId).viewport(
          list,
          rows,
          () =>
            sessionCollection(project, query).rows.filter((row) =>
              row.kind === "session"
            )
              .map((row) => row.key),
        );
      }
    },
    async projectSession(project, preferred, attention, includeDestination) {
      const connection = sidecars.connection(project.sidecarId);
      const result = await connection.rpc.call("navigation.default", {
        directory: project.directory,
        preferred,
        ...(attention ? { attention: true } : {}),
        ...(includeDestination ? { includeDestination: true } : {}),
      });
      if (!stopped && result) {
        const resolved = projectOwner(project.sidecarId).resolve(
          project.directory,
        );
        const model = inbox(project.sidecarId);
        if (
          result.projectTasks?.length &&
          (model.projectTasks(resolved) === undefined ||
            model.tasksRevalidating?.(resolved))
        ) {
          model.mergeProjectTasks?.(resolved, result.projectTasks);
        }
        if (result.openedSessions) {
          model.mergeProjectOpenedMarks?.(resolved, result.openedSessions);
        }
        if (result.taskSessions?.length) {
          learnSessions(
            project.sidecarId,
            result.taskSessions.map(listedSession),
            "live",
          );
        }
      }
      return result;
    },
    cachedProjectPreview(project, preferred) {
      const cache = localCaches.get(project.sidecarId);
      const owner = projectOwner(project.sidecarId);
      const resolved = owner.resolve(project.directory);
      const scopes = new Set([
        project.directory,
        resolved,
        ...owner.scopes(resolved),
      ]);
      const cached = cache?.project(resolved) ??
        cache?.project(project.directory);
      ensureCachedProject(project.sidecarId, project.directory, {
        deferNotify: true,
      });
      if (resolved !== project.directory) {
        ensureCachedProject(project.sidecarId, resolved, { deferNotify: true });
      }
      const inboxModel = inboxes.get(project.sidecarId);
      const projectTaskSource = inboxModel?.projectTasks(resolved) ??
        inboxModel?.projectTasks(project.directory) ??
        (cached ? inboxModel?.state.inbox.tasks : undefined) ?? [];
      const liveTasks = projectTaskSource.filter((task) =>
        scopes.has(task.directory)
      );
      const liveRows = listOwners.get(project.sidecarId)?.peek([...scopes]) ??
        [];
      const extraOpened = new Set(
        inboxModel?.openedMarks(resolved).keys() ?? [],
      );
      const factRows: import("@otk/protocol").SessionStructure[] = [];
      const knownRowIDs = new Set(liveRows.map((row) => row.id));
      const taskSessionIDs = new Set(
        liveTasks.flatMap((task) => [
          ...task.sessions,
          ...(task.reopenSession ? [task.reopenSession] : []),
        ]),
      );
      const candidateIDs = new Set<string>([
        ...(preferred ? [preferred] : []),
        ...extraOpened,
        ...taskSessionIDs,
      ]);
      for (const sessionID of candidateIDs) {
        if (knownRowIDs.has(sessionID)) continue;
        const fact = sessionFacts.get(project.sidecarId, sessionID);
        if (
          !fact || fact.deleted ||
          !sessionBelongsToProjectPreview(fact, scopes, taskSessionIDs)
        ) continue;
        knownRowIDs.add(sessionID);
        factRows.push({
          id: fact.id,
          directory: fact.directory,
          ...(fact.parentID ? { parentID: fact.parentID } : {}),
          title: fact.title,
          timeCreated: fact.time?.created ?? 0,
        });
      }
      if (!cached && !liveTasks.length && !liveRows.length) return undefined;
      const preview = selectCachedProjectPreview(
        cached,
        preferred,
        liveTasks,
        factRows.length ? [...liveRows, ...factRows] : liveRows,
        extraOpened,
      );
      if (!preview) return undefined;
      return {
        selection: {
          sidecarId: project.sidecarId,
          sessionID: preview.sessionID,
        },
        destination: preview.destination,
      };
    },
    cachedSessionPreview(target) {
      const cache = localCaches.get(target.sidecarId);
      if (!cache) return undefined;
      const owner = projectOwner(target.sidecarId);
      const inboxModel = inboxes.get(target.sidecarId);
      const liveTasks = inboxModel?.allTasks?.() ??
        inboxModel?.state.inbox.tasks ?? [];
      const preview = selectCachedSessionPreview(
        cache.loadedProjects(),
        target.sessionID,
        liveTasks,
        target.rootID,
        (sessionID) => sessionFacts.get(target.sidecarId, sessionID),
        (directory) => owner.resolve(directory),
      );
      if (!preview) {
        ensureCachedSession(target.sidecarId, target, { deferNotify: true });
        return undefined;
      }
      ensureCachedProject(
        target.sidecarId,
        preview.cachedDirectory ?? preview.destination.directory,
        { deferNotify: true },
      );
      return {
        selection: {
          ...target,
          sessionID: preview.sessionID,
        },
        destination: preview.destination,
      };
    },
    projectDirectory: (sidecar, directory, repoID) =>
      projectOwner(sidecar).resolve(directory, repoID),
    inbox,
    visibleCommands: catalogs.visibleCommands,
    fileFacts,
    directoryCatalog: (id, directory, sessionID) => {
      live();
      const target = catalogTarget(id, sessionID);
      if (target === undefined) throw new Error("Session harness is unknown");
      return catalogs.directoryOwner(id, target).acquire(directory);
    },
    draftCatalogs: (id, directory, instanceIDs, selectedInstance) => {
      live();
      const leases = new Map<string, DirectoryCatalogLease>();
      let current = selectedInstance;
      let disposed = false;
      for (const instanceID of new Set(instanceIDs)) {
        const lease = catalogs.directoryOwner(id, instanceID).acquire(
          directory,
        );
        leases.set(instanceID, lease);
        if (instanceID !== current) {
          void lease.warm(["models", "agents"]).catch(() => {});
        }
      }
      return {
        leases,
        selected: () => (current ? leases.get(current) : undefined),
        select(instanceID) {
          if (disposed || current === instanceID) return;
          current = instanceID;
          if (current && !leases.has(current)) {
            leases.set(
              current,
              catalogs.directoryOwner(id, current).acquire(directory),
            );
          }
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          for (const lease of leases.values()) lease.release();
          leases.clear();
        },
      };
    },
    frecencyCatalog: (id, directory) => {
      live();
      return catalogs.frecencyOwner(id).acquire(directory);
    },
    permissionPreview(target) {
      live();
      function connection(): CatalogConnection {
        const place = target();
        if (!place) {
          return { key: undefined, connected: false, available: false };
        }
        const { sidecarId } = place;
        const snapshot = approvals(sidecarId).state.snapshot;
        return {
          key: JSON.stringify([
            place,
            server(sidecarId)?.connectionVersion,
            snapshot.revision,
            snapshot.projectRevision,
          ]),
          connected: connected(sidecarId),
          available: true,
        };
      }
      const resource = createCatalogResource({
        connection,
        factory,
        load(signal) {
          const place = target();
          if (!place) {
            return Promise.reject(new Error("The draft is no longer open"));
          }
          const { sidecarId, directory, instance } = place;
          return sidecars.connection(sidecarId).rpc.call(
            "permission.preview",
            { directory, instance },
            { signal, presentation: "background" },
          );
        },
      });
      return { connection, resource };
    },
    approvals,
    forms: (id) => requests(id).forms(),
    tabs,
    projectSessionMapCollection(project, query = "", filters) {
      const input = tabInput(project);
      // Search is applied once, after map visibility. Reuse the unfiltered
      // collection demand so hidden helper matches cannot create a second list.
      const base = sessionCollection(project);
      const entities = input.entities ?? tabs(project).entities();
      const owner = projectOwner(project.sidecarId);
      const leaves = owner.contributingLeaves(input.directory);
      const directories = [
        ...new Set([
          input.directory,
          ...input.directories ?? [],
          ...owner.sessionMapScopes(input.directory),
        ]),
      ];
      const leafInputs = leaves.map((leaf) =>
        leaf === input.directory
          ? input
          : tabInput({ sidecarId: project.sidecarId, directory: leaf })
      );
      const inboxModel = inbox(project.sidecarId);
      const rawTasks = [
        ...leafInputs.flatMap((leafInput) => leafInput.inbox.tasks),
        ...inboxModel.state.inbox.tasks,
      ];
      const taskIDs = [...new Set(rawTasks.map((task) => task.id))];
      const roots = discoveredMembership(
        entities,
        discoveredScopes(input.directory, directories),
      );
      // List rows are usable before index admission. Keep their published
      // hierarchy; the index enriches and overrides them when it arrives.
      const listed = [
        ...directories.flatMap((directory) =>
          cachedProjectSessionRows(
            localCaches.get(project.sidecarId)?.project(directory),
            directory,
          )
        ),
        ...listOwner(project.sidecarId).peek(directories),
        ...taskIDs.flatMap((taskID) =>
          taskMapOwners.get(JSON.stringify([project.sidecarId, taskID]))
            ?.resource.state.value ?? []
        ),
      ];
      const opened = new Set<string>(
        inboxModel.openedMarks(project.directory).keys(),
      );
      for (const leaf of leaves) {
        for (const id of inboxModel.openedMarks(leaf).keys()) opened.add(id);
      }
      const collected = collectSessionMapInputs({
        directory: input.directory,
        directories,
        tasks: rawTasks,
        listed,
        entries: leafInputs.flatMap((leafInput) =>
          leafInput.context ?? leafInput.entries
        ),
        discoveredRoots: roots,
        opened,
        sessionRecord: (sessionID) =>
          sessionFacts.get(project.sidecarId, sessionID),
        isActive: (sessionID) =>
          entityRequiresVisibility(
            entities.get(entityKey("session", sessionID)),
          ),
      });
      const map = projectSessionMap(
        collected.project,
        collected.tasks,
        collected.sessions,
        filters,
      );
      const value = sessionMapRows(collected.project, map, query);
      const session = (id: string) => collected.sessionsByID.get(id);
      const read = base.state;
      return read.tag === "ready" || read.tag === "empty"
        ? {
          tag: value.some((row) =>
              row.kind === "session" ||
              row.kind === "heading" && (row.count ?? 0) > 0
            )
            ? "ready"
            : "empty",
          value,
          filterCounts: map.filterCounts,
          session,
        }
        : read.tag === "unsupported"
        ? { ...read, filterCounts: map.filterCounts, session }
        : { ...read, value, filterCounts: map.filterCounts, session };
    },
    taskSessionMap(project, taskID) {
      const { sidecarId } = project;
      const key = JSON.stringify([sidecarId, taskID]);
      let owner = taskMapOwners.get(key);
      if (!owner) {
        const resource = createCatalogResource<
          readonly import("./tabs.ts").SessionMapSession[]
        >({
          factory,
          connection() {
            const task = inbox(sidecarId).state.inbox.tasks.find((task) =>
              task.id === taskID
            );
            return {
              key: JSON.stringify([server(sidecarId)?.connectionVersion, task]),
              connected: connected(sidecarId),
              available: true,
            };
          },
          async load(signal) {
            const sessions = await sidecars.connection(sidecarId).rpc.call(
              "tasks.sessionsList",
              { taskID },
              { signal, presentation: "background" },
            );
            signal.throwIfAborted();
            learnSessions(sidecarId, sessions.map(listedSession), "live");
            return sessions;
          },
        });
        taskMapOwners.set(key, owner = { sidecarId, resource });
      }
      owner.resource.connect();
      return owner.resource;
    },
    holdTaskOrder(p) {
      const model = tabs(p);
      model.update(tabInput(p));
      return model.holdOrder();
    },
    moveProject: (id, move) => projectOrder(id).move(move),
    localCache,
    programs,
    async mutateProgram<M extends ProgramMutation>(
      id: string,
      method: M,
      params: RpcParams<M>,
    ): Promise<RpcResult<M>> {
      if (collectionProgramMethod(method)) {
        return await programs(id).mutate(
          method,
          params as RpcParams<typeof method>,
        ) as RpcResult<M>;
      }
      const result = await sidecars.connection(id).rpc.call(method, params);
      await Promise.all([
        programs(id).settled(result.revision),
        "orderRevision" in result
          ? projectOrder(id).settled(result.orderRevision)
          : undefined,
      ]);
      return result;
    },
    entry,
    server,
    connected,
    linked,
    rememberSessionOwner(id, sessionID, owner) {
      rememberSessionOwners(id, [[sessionID, owner]]);
    },
    declares,
    advertised,
    instanceReady,
    formReady: (id, request) => {
      if (request.instance !== undefined) {
        return instanceReady(id, request.instance) &&
          !!instance(server(id)?.roster, request.instance)?.capabilities
            .includes("forms");
      }
      const sessionID = request.owner.kind === "session"
        ? request.owner.sessionID
        : undefined;
      return linked(id, sessionID) && declares(id, "forms", sessionID);
    },
    containerTerminal: (id, sessionID) => {
      const target = harnessFor(id, sessionID);
      if (
        !target?.capabilities.includes("containerTerminal") ||
        !target.containerTerminal
      ) return;
      return {
        ...target.containerTerminal,
        instanceLabel: target.container || target.kind === "opencode-in-docker"
          ? instanceLabel(target, programs(id).profile(target.id))
          : undefined,
      };
    },
    projected: (id, sessionID) => projection(id).get(sessionID),
    projectedProject: (id, directory) => {
      const owner = projection(id);
      return projectOwner(id).input(directory).entries.map((entry) =>
        owner.get(entry.id)!
      ).filter(Boolean);
    },
    observeEntries: (id, listener) => projection(id).subscribe(listener),
    observeIndex: (id, listener) => {
      let previous = o.index.changes(id);
      const observer: FrameObserver = {
        frame(server, _frame, accepted) {
          if (server !== id || !accepted) return;
          const changes = o.index.changes(id);
          if (changes && changes !== previous) {
            previous = changes;
            listener(changes);
          }
        },
      };
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    ...providerPorts,
    knowledgeSearch(sidecarId) {
      return createKnowledgeSearch(
        sidecars.connection(sidecarId).rpc,
        factory,
        sidecarId,
      );
    },
    entries,
    metadataEntries: () =>
      sidecars.state.list.flatMap((s) => projectOwner(s.id).metadata()),
    indexEntries: (id) => o.index.partition(id),
    confirmSessionWrite(id, receipt, field) {
      if (o.index.confirmSession(id, receipt, field)) projectIndex(id, false);
    },
    indexChanges: (id) => o.index.changes(id),
    receive,
    taskActions: (p) => {
      const rpc = sidecars.connection(p.sidecarId).rpc;
      return {
        ...createTaskActions(rpc, p.directory, taskWriter(p.sidecarId)),
        async reorder(ids) {
          const tasks = new Map(
            inbox(p.sidecarId).state.inbox.tasks.map((task) => [task.id, task]),
          );
          const scopes = new Map<string, string[]>();
          for (const id of ids) {
            const directory = tasks.get(id)?.directory ?? p.directory;
            const values = scopes.get(directory) ?? [];
            values.push(id);
            scopes.set(directory, values);
          }
          for (const [directory, values] of scopes) {
            await createTaskActions(rpc, directory).reorder(values);
          }
        },
      };
    },
    anyAdvertised: (capability) =>
      sidecars.state.list.some((s) => advertised(s.id, capability)),
    anyDeclared: (capability) =>
      sidecars.state.list.some((s) =>
        s.roster?.instances.some((target) =>
          target.capabilities.includes(capability)
        ) ?? s.capabilities.includes(capability)
      ),
    connectionKey: (id) => {
      const value = server(id);
      return value && connectionGeneration(value);
    },
    projectEntries: (p) =>
      projectOwner(p.sidecarId).input(p.directory).entries.flatMap((entry) => {
        const row = o.index.get(p.sidecarId, entry.id);
        return row ? [row] : [];
      }),
    projectRow: (p, now) =>
      projectOwner(p.sidecarId).row(
        projectOwner(p.sidecarId).resolve(p.directory),
        now,
      ),
    entities: (server) => inbox(server).entities,
    syncDraftAttention(origin = "live") {
      if (stopped || !o.draftAttention) return;
      const ids = new Set<string>([
        ...inboxes.keys(),
        ...sidecars.state.list.map((s) => s.id),
      ]);
      for (const id of ids) syncDraftOverlay(id, origin);
    },
    draftSessionForProject(project) {
      const resolved = projectOwner(project.sidecarId).resolve(
        project.directory,
      );
      return draftSessionsByProject.get(project.sidecarId)?.get(resolved)?.[0];
    },
    draftSessionsForProject(project) {
      const resolved = projectOwner(project.sidecarId).resolve(
        project.directory,
      );
      return draftSessionsByProject.get(project.sidecarId)?.get(resolved) ?? [];
    },
    draftPendingForProject(project) {
      const resolved = projectOwner(project.sidecarId).resolve(
        project.directory,
      );
      return draftPendingByProject.get(project.sidecarId)?.get(resolved) ?? [];
    },
    projectMetadata: (p) => tabInput(p).entries as readonly MergedMetadata[],
    metadataEntry: (id, sessionID) => projectOwner(id).entry(sessionID),
    sessionTitle: (id, sessionID) =>
      projectOwner(id).entry(sessionID)?.title ??
        sessionFacts.get(id, sessionID)?.title,
    sessionRecord: (id, sessionID) => sessionFacts.get(id, sessionID),
    projectContents: (p) => {
      const { state } = sessionCollection(p);
      const resolved = projectOwner(p.sidecarId).resolve(p.directory);
      if (inbox(p.sidecarId).projectTasks(resolved) === undefined) {
        return "loading";
      }
      return state.value?.some((row) => row.kind === "session" || !!row.group)
        ? "items"
        : state.tag === "empty" ||
            (state.tag === "loading" && state.refreshing === true &&
              state.value !== undefined)
        ? "empty"
        : "loading";
    },
    sessionCollection,
    sessionRows: (p, query) => sessionCollection(p, query).rows,
    projectsReady: () =>
      sidecars.state.list.every((s) =>
        projectOrder(s.id).ready && programs(s.id).ready &&
        inbox(s.id).state.ready
      ),
    projectProgress: (p) => o.index.progress(p.sidecarId, p.directory),
    checkoutLabel: (id, directory) => projectOwner(id).label(directory),
    projectLabel: (id, directory) => projectOwner(id).projectLabel(directory),
    notificationLocation({ sidecar, session }, operation) {
      const entry = session ? o.index.getMetadata(sidecar, session) : undefined;
      const projects = projectOwner(sidecar);
      const source = operation?.directory ?? entry?.directory;
      if (!source) return undefined;
      const directory = projects.resolve(source, entry?.projectID);
      const project = { sidecarId: sidecar, directory };
      const model = tabs(project);
      model.update(tabInput(project));
      const title = operation?.pendingID
        ? "New session"
        : session
        ? sessionTitle(session, entry?.title ?? operation?.label)
        : undefined;
      const task = operation?.taskID
        ? model.tasks().find(({ id }) => id === operation.taskID)?.name
        : session
        ? model.taskTitleFor(session)
        : undefined;
      return {
        project: projects.projectIdentity(directory),
        task: task ?? (!operation ? title : undefined),
        session: title,
      };
    },
    async updateProject({ sidecarId, directory, projectID }, patch) {
      if (patch.name !== undefined && Object.keys(patch).length === 1) {
        const before = inbox(sidecarId).state.inbox.summaries?.[directory]
          ?.presentation?.name;
        return await nameWriter(sidecarId).change({
          directory,
          projectID,
          name: patch.name,
          before,
        });
      }
      await sidecars.connection(sidecarId).rpc.call("project.update", {
        directory,
        projectID,
        patch,
      });
    },
    duplicateProjectName: (name) => {
      for (const s of sidecars.state.list) projectOwner(s.id);
      void nameClock.state.keys[name];
      return (names.get(name) ?? 0) > 1;
    },
    projects: (now) => {
      // The configured server list is durable before any server answers.
      const rows = sidecars.state.list.flatMap((s, serverOrder) => {
        const order = projectOrder(s.id);
        const replica = programs(s.id);
        if (!order.hasData || !(replica.hasData ?? replica.ready)) return [];
        const owner = projectOwner(s.id);
        return owner.directories().flatMap((directory) => {
          const row = owner.row(directory, now)!;
          const slot = order.slot(directory);
          if (!slot && !order.ready) return [];
          const program = slot ? replica.member(slot.id) : undefined;
          const unsettled = nameWriter(s.id).unsettled(directory) ||
            !!slot &&
              (order.unsettled(slot.id) ||
                !!replica.unsettledProject?.(slot.id));
          if (!slot) {
            let reported = missingOrder.get(s.id);
            if (!reported) missingOrder.set(s.id, reported = new Set());
            if (!reported.has(directory)) {
              reported.add(directory);
              reportDiagnostic(
                o.diagnostic ?? console.warn,
                new Error(
                  `project order missing directory: ${s.id} ${directory}`,
                ),
              );
            }
          }
          let labelled = labelledRows.get(row);
          if (
            !labelled || labelled.label !== s.label ||
            labelled.otkProjectID !== slot?.id ||
            labelled.program !== program || labelled.unsettled !== unsettled
          ) {
            labelled = {
              ...row,
              unsettled,
              sidecarId: s.id,
              label: s.label,
              otkProjectID: slot?.id,
              program,
            };
            labelledRows.set(row, labelled);
          }
          return [{ row: labelled, serverOrder, slot }];
        });
      });
      return projectHierarchy(orderProjectRows(rows));
    },
    tabSnapshot(p) {
      const input = tabInput(p);
      void input.entries;
      void input.taskActivity;
      void input.inbox;
      void input.discoveredDirectories;
      return input;
    },
    bindTaskNavigation(navigation) {
      taskNavigation = navigation;
    },
    syncTabs(p, input, selected) {
      const model = tabs(p);
      input = tabInput(p);
      model.update(input);
      if (taskNavigation) return;
      const id = selected?.sidecarId === p.sidecarId
        ? selected.sessionID
        : undefined;
      if (
        id &&
        model.entry(id) &&
        model.state.sessionID !== id
      ) model.observeSelection(id, selected?.taskMember);
    },
    historySources: () =>
      sidecars.state.list.filter((s) =>
        s.id === visible?.project.sidecarId && advertised(s.id, "history")
      )
        .map((s) => ({ id: s.id, connection: sidecars.connection(s.id) })),
    observe(observer) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    add: (url, label) => sidecars.add(url, label),
    remove(id) {
      sentScopes.delete(id);
      welcomedServers.delete(id);
      pendingEntityFreshness.delete(id);
      cachedCapabilities.delete(id);
      knownSessionOwners.delete(id);
      hydratedCacheProjects.delete(id);
      sessionFacts.clear(id);
      requestedCacheDirectories.delete(id);
      requestedCacheSessions.delete(id);
      hydrators.get(id)?.stop();
      hydrators.delete(id);
      foregroundReleases.get(id)?.();
      foregroundReleases.delete(id);
      localCaches.get(id)?.close();
      localCaches.delete(id);
      historyPendingByServer.delete(id);
      signingReplicas.get(id)?.stop();
      signingReplicas.delete(id);
      targetReplicas.get(id)?.stop();
      targetReplicas.delete(id);
      pluginReplicas.get(id)?.stop();
      pluginReplicas.delete(id);
      storageUsageOwners.get(id)?.stop();
      storageUsageOwners.delete(id);
      programReplicas.get(id)?.stop();
      programReplicas.delete(id);
      orders.get(id)?.stop();
      orders.delete(id);
      missingOrder.delete(id);
      requestSubscriptions.get(id)?.();
      requestSubscriptions.delete(id);
      listOwners.get(id)?.stop();
      listOwners.delete(id);
      progressOwners.get(id)?.stop();
      progressOwners.delete(id);
      for (const [key, owner] of taskMapOwners) {
        if (owner.sidecarId !== id) continue;
        owner.resource.dispose();
        taskMapOwners.delete(key);
      }
      for (const release of projectReleases.get(id) ?? []) release();
      projectReleases.delete(id);
      for (const label of projectLabels.get(id)?.values() ?? []) {
        countName(label, -1);
      }
      projectLabels.delete(id);
      projectOwners.delete(id);
      projectRetention.delete(id);
      for (const [key, cache] of tabInputs) {
        if (cache.server === id) tabInputs.delete(key);
      }
      fileFactOwners.get(id)?.stop();
      fileFactOwners.delete(id);
      formsRevisions.delete(id);
      catalogs.remove(id);
      o.index.remove(id);
      for (const observer of observers) observer.removed?.(id);
      inboxes.get(id)?.stop();
      inboxes.delete(id);
      draftOverlays.delete(id);
      draftSessionsByProject.delete(id);
      draftPendingByProject.delete(id);
      approvalModels.get(id)?.stop();
      approvalModels.delete(id);
      settingOwners.get(id)?.stop();
      settingOwners.delete(id);
      o.retirePermissionActivityDisclosures?.(id);
      projections.get(id)?.stop();
      projections.delete(id);
      for (const [key, model] of tabModels) {
        if (!key.startsWith(`${id}/`)) continue;
        model.stop();
        tabModels.delete(key);
      }
      sidecars.remove(id);
    },
    shellLayout: () => shellLayout.state.layout,
    disclosureStatus: shellLayout.disclosureStatus,
    discoveredCollapse: (collapsed) =>
      shellLayout.disclosure("discoveredCollapsed", collapsed),
    layout: shellLayout.patch,
    projectCollapse: (project, collapsed) =>
      shellLayout.disclosure(disclosureLayoutField(project), collapsed),
    treeCollapse: (target, collapsed) =>
      shellLayout.disclosure(disclosureLayoutField(target), collapsed),
    async rememberLocation(location) {
      await sidecars.connection(LOCAL_SIDECAR).rpc.call(
        "layout.location",
        location,
      );
    },
    async inactive(p, inactive) {
      await sidecars.connection(p.sidecarId).rpc.call("projects.inactive", {
        directory: p.directory,
        inactive,
      });
    },
    async setProgramContainer(setting) {
      const replica = programs(LOCAL_SIDECAR);
      const result = await sidecars.connection(LOCAL_SIDECAR).rpc.call(
        "programs.container",
        setting,
      );
      await replica.settled(result.revision);
    },
    async changeProgramContainer(action) {
      await sidecars.connection(LOCAL_SIDECAR).rpc.call(
        `programs.container.${action}`,
        { program: "other" },
      );
    },
    async setExecution(sidecarId, setting) {
      if (o.approvalStorage !== undefined) {
        await settingChoices(sidecarId).save({
          method: "execution.set",
          params: setting,
        });
        return;
      }
      const replica = programs(sidecarId);
      const result = await sidecars.connection(sidecarId).rpc.call(
        "execution.set",
        setting,
      );
      await replica.settled(result.revision);
    },
    async controlExecution(sidecarId, action, target) {
      await sidecars.connection(sidecarId).rpc.call(
        `programs.container.${action}`,
        target,
      );
    },
    async applyExecutionTemplate(sidecarId, instance) {
      await sidecars.connection(sidecarId).rpc.call(
        "programs.container.applyTemplate",
        { instance },
      );
    },
    upgradeExecutionContainer(sidecarId, instance) {
      return sidecars.connection(sidecarId).rpc.call(
        "programs.container.upgrade",
        { instance },
      );
    },
    drainExecutionContainer(sidecarId, instance, target) {
      return sidecars.connection(sidecarId).rpc.call(
        "programs.container.drain",
        target ? { instance, target } : { instance },
      );
    },
    async cancelExecutionDrain(sidecarId, instance) {
      await sidecars.connection(sidecarId).rpc.call(
        "programs.container.cancelDrain",
        { instance },
      );
    },
    setPreference(key, value, options) {
      return sidecars.connection(LOCAL_SIDECAR).rpc.call("prefs.set", {
        key,
        value,
      }, options);
    },
    setRecentModels(value) {
      return api.setPreference("models.recent", value, {
        presentation: "background",
      });
    },
    chooseAutoPrograms(id, value) {
      settingChoices(id).choose({ method: "programs.auto", params: { value } });
    },
    requestedAutoPrograms(id) {
      const choice = settingChoices(id).requested("programs.auto");
      return choice?.method === "programs.auto"
        ? choice.params.value
        : undefined;
    },
    chooseExecution(id, setting) {
      settingChoices(id).choose({ method: "execution.set", params: setting });
    },
    requestedExecution(id, scope) {
      const choice = settingChoices(id).requested(executionChoiceKey(scope));
      return choice?.method === "execution.set" ? choice.params : undefined;
    },
    chooseTemplates(id, templates) {
      settingChoices(id).choose({
        method: "projects.templates",
        params: { templates },
      });
    },
    requestedTemplates(id) {
      const choice = settingChoices(id).requested("projects.templates");
      return choice?.method === "projects.templates"
        ? choice.params.templates
        : undefined;
    },
    chooseInactive({ sidecarId, directory }, inactive) {
      settingChoices(sidecarId).choose({
        method: "projects.inactive",
        params: { directory, inactive },
      });
    },
    requestedInactive({ sidecarId, directory }) {
      const choice = settingChoices(sidecarId).requested(
        JSON.stringify(["projects.inactive", directory]),
      );
      return choice?.method === "projects.inactive"
        ? choice.params.inactive
        : undefined;
    },
    stop() {
      for (const owner of hydrators.values()) owner.stop();
      hydrators.clear();
      for (const release of foregroundReleases.values()) release();
      foregroundReleases.clear();
      for (const cache of localCaches.values()) cache.close();
      localCaches.clear();
      hydratedCacheProjects.clear();
      requestedCacheDirectories.clear();
      requestedCacheSessions.clear();
      historyPendingByServer.clear();
      for (const owner of settingOwners.values()) owner.stop();
      settingOwners.clear();
      for (const replica of programReplicas.values()) replica.stop();
      programReplicas.clear();
      for (const replica of signingReplicas.values()) replica.stop();
      signingReplicas.clear();
      for (const replica of targetReplicas.values()) replica.stop();
      targetReplicas.clear();
      for (const owner of pluginReplicas.values()) owner.stop();
      pluginReplicas.clear();
      for (const owner of storageUsageOwners.values()) owner.stop();
      storageUsageOwners.clear();
      for (const order of orders.values()) order.stop();
      orders.clear();
      for (const release of requestSubscriptions.values()) release();
      requestSubscriptions.clear();
      if (stopped) return;
      stopped = true;
      sessionReferences.clear();
      for (const owner of listOwners.values()) owner.stop();
      listOwners.clear();
      for (const owner of progressOwners.values()) owner.stop();
      progressOwners.clear();
      for (const owner of taskMapOwners.values()) owner.resource.dispose();
      taskMapOwners.clear();
      stopLinks();
      for (const releases of projectReleases.values()) {
        for (const release of releases) {
          release();
        }
      }
      projectReleases.clear();
      projectOwners.clear();
      projectRetention.clear();
      tabInputs.clear();
      catalogs.releaseVisible();
      for (const owner of fileFactOwners.values()) owner.stop();
      fileFactOwners.clear();
      formsRevisions.clear();
      catalogs.stop();
      for (const [id, model] of approvalModels) {
        model.stop();
        o.retirePermissionActivityDisclosures?.(id);
      }
      for (const model of tabModels.values()) model.stop();
      approvalModels.clear();
      for (const projection of projections.values()) projection.stop();
      projections.clear();
      tabModels.clear();
      for (const inbox of inboxes.values()) inbox.stop();
      inboxes.clear();
      draftOverlays.clear();
      draftSessionsByProject.clear();
      draftPendingByProject.clear();
      pendingEntityFreshness.clear();
      observers.clear();
      sidecars.stop();
    },
  };
  return api;
}
