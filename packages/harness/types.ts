// SPDX-License-Identifier: LGPL-3.0-only
import { FailureCause, type FailureFacts } from "@otk/protocol";
import type {
  Capabilities,
  ContentClock,
  ContentOp,
  ContentSession,
  MessageCursor,
  MessagePage,
  OperationContext,
  TranscriptInvalidation,
} from "@otk/protocol";
import type { SessionMetadata } from "@otk/protocol";
import type { HarnessProblem, HarnessState } from "@otk/protocol";
import type { SessionIndexView } from "./index.ts";
export type {
  AgentsCapability,
  CallbacksCapability,
  Capabilities,
  CapabilityName,
  CommandsCapability,
  DigestsCapability,
  FilesCapability,
  HistoryAttachmentRef,
  HistoryCapability,
  ModelsCapability,
  OperationContext,
  PermissionsCapability,
  PromptCapability,
  ProvidersCapability,
  QuestionsCapability,
  ResourcesCapability,
  RevertCapability,
  ShellCapability,
  UsageCapability,
} from "@otk/protocol";
export interface HarnessSink {
  /** When provided, index callbacks and this view share the publisher's scope. */
  readonly index?: SessionIndexView;
  /** Identities demanding keyed startup hydration, not the retained population. */
  readonly retainedSessions?: readonly string[];
  /** Select retained terminal identities from bounded delivery candidates. */
  retainedTerminalSessions?(candidates: readonly string[]): readonly string[];
  connection(state: HarnessState, problem?: HarnessProblem): void;
  capabilitiesChanged?(): void;
  /** Background failure with producer-selected safe copy; never a session error.
   * Original causes remain at the producer's diagnostic port. */
  error?(value: { code: string; message: string }): void;
  /** Scoped consumers reconcile only the supplied rows; absence is not deletion. */
  indexReset(entries: SessionMetadata[]): void;
  indexUpsert(entry: SessionMetadata): void;
  /** Authoritative deletion, not cache eviction. */
  indexRemove(sessionID: string): void;
  /** Complete scalar catalog/activity authority, independently of digest readiness. */
  projectAuthority?(activity: "current" | "unknown"): void;
  /** Reported scope authority, independently of ambient project readiness. */
  projectDirectoryAuthority?(
    directory: string,
    authority: "current" | "unknown",
  ): void;
  /** Join this inventory packet before declaring project authority. The fence
   * remains callable between bounded steps, not just at submission. */
  projectSeeds?(
    projects: readonly ProjectSeed[],
    current?: () => boolean,
  ): void | Promise<void>;
  /** False: the presentation cannot be placed without reconciling inventory. */
  projectMetadata?(
    project: ProjectMetadata,
    source: "event" | "reply",
  ): boolean;
  content(sessionID: string, op: ContentOp, clock?: ContentClock): void;
  /** Storage-only native mutation; does not create a subscription or a frame. */
  heldContent?(
    sessionID: string,
    op: import("./transcript-publication.ts").TranscriptObservation,
  ): void;
  /** An authoritative change without a renderable replacement yet. */
  heldRepair?(sessionID: string, target: HeldRepair): void;
  /** This generation has a historical backlog; native readiness is separate. */
  historyStarted?(): void;
  bootstrapComplete(): void;
  invalidate(value: TranscriptInvalidation): void;
}
export type HeldRepair =
  | { kind: "message"; messageID: string }
  | { kind: "revert"; boundaryID?: string }
  | { kind: "compaction" };
/** Native event delivery pressure, not a content-completeness certificate. */
export interface EventDispatchPressure {
  generation: number;
  received: number;
  handled: number;
  queued: number;
  queuedBytes: number;
  oldestAgeMs: number;
  nativeLagMs: number;
  maxNativeLagMs: number;
  handlerMs: number;
  activeType?: string;
  backpressured: boolean;
  refresh?: { pending: number; active?: string; oldestAgeMs: number };
}
export type ProjectPresentation = Pick<
  import("@otk/protocol").CatalogProject,
  "id" | "name" | "color"
>;
export interface ProjectMetadata {
  presentation: ProjectPresentation;
  updated: number;
  /** Native inventory guard; metadata updates must not change placement. */
  topology: string;
}
/** Normalize the native PATCH/event/inventory envelope without inferring placement. */
export function projectMetadata(
  project: Record<string, unknown>,
  root: "worktree" | "canonical",
  presentation: (
    project: { id: string; name?: string; icon?: { color: string } },
  ) => ProjectPresentation,
): ProjectMetadata | undefined {
  const { id, name, icon, time, sandboxes } = project;
  const updated = time && typeof time === "object"
    ? Reflect.get(time, "updated")
    : undefined;
  const archived = time && typeof time === "object"
    ? Reflect.get(time, "archived")
    : undefined;
  const color = icon && typeof icon === "object"
    ? Reflect.get(icon, "color")
    : undefined;
  if (
    typeof id !== "string" || typeof project[root] !== "string" ||
    typeof updated !== "number" || !Number.isFinite(updated) ||
    (archived !== undefined && typeof archived !== "number") ||
    (name !== undefined && typeof name !== "string") ||
    (color !== undefined && typeof color !== "string") ||
    !Array.isArray(sandboxes) ||
    sandboxes.some((item) => typeof item !== "string")
  ) return;
  return {
    presentation: presentation({
      id,
      name,
      icon: color ? { color } : undefined,
    }),
    updated,
    topology: JSON.stringify([project[root], archived, [...sandboxes].sort()]),
  };
}
export interface ProjectSeed {
  presentation?: ProjectPresentation;
  nativeProject?: Pick<ProjectMetadata, "updated" | "topology">;
  /** All native projects matching this directory in inventory, including multi-owner roots. */
  observedProjects?: readonly { id: string; topology: string }[];
  directory: string;
  /** Native facts for the core identity owner; one per distinct native owner. */
  identities?: readonly ProjectIdentityFact[];
  /** Compatibility for injected harnesses; removal never erases learned ownership. */
  topology?: import("@otk/protocol").ProjectTopology | null;
  /** Omitted when native population authority is unavailable. */
  hasSessions?: boolean;
  sessionCount: number | null;
  lastActivity: number | null;
  authority: "current" | "stale" | "unknown";
}
export interface ProjectIdentityFact {
  /** Persistent native source identity, independent of current connection. */
  source: string;
  repoID: string;
  canonicalRoot?: string;
  /** Local Git evidence for one checkout, independent of the native project ID. */
  repository?: {
    checkout: string;
    /** Null: the checkout is gone and this evidence names no repository. */
    root: string | null;
    present: boolean;
    /** `git` reads the checkout itself; the others recover a removed one. */
    evidence: "git" | "worktree-metadata" | "name" | "none";
    /** Null proves no usable remote. Omitted on an unknown or failed read. */
    remote?: { key: string; owner?: string } | null;
  };
  /** Null means unrecorded; an empty native subpath instead proves an exact root. */
  recordedRoot?: string | null;
  historicalRoots?: readonly string[];
  /** Undefined is a failed/unsupported read, never an authoritative empty set. */
  inventory?: readonly {
    directory: string;
    kind: "checkout" | "worktree" | "unknown";
  }[];
}
export interface SessionIdentity {
  id: string;
  directory: string;
  projectID?: string;
  parentID?: string;
  archived?: boolean;
  delivered?: import("@otk/protocol").DeliveredEvidence;
}
export type SessionIdentityPriority = "user" | "background";
export type HydratePriority = "interactive" | "background";
export interface HarnessToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnlyHint?: boolean;
}
export interface HarnessToolCallContext {
  readonly sessionID?: string;
  readonly directory: string;
}
export interface HarnessToolCallResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError?: boolean;
}
export interface HarnessToolAttachment {
  readonly directory: string;
  readonly serverName: string;
  readonly serverVersion: string;
  readonly instructions?: string;
  readonly tools: readonly HarnessToolDefinition[];
  call(
    name: string,
    args: Record<string, unknown>,
    context: HarnessToolCallContext,
    signal: AbortSignal,
  ): Promise<HarnessToolCallResult>;
}
export interface HarnessToolHandle {
  update(next: Pick<HarnessToolAttachment, "instructions" | "tools">): void;
  close(): void;
}
export interface HarnessToolHost {
  attach(input: HarnessToolAttachment): HarnessToolHandle;
}
export interface HarnessCore {
  readonly toolHost?: HarnessToolHost;
  readonly kind: string;
  /** Absent means the adapter has not declared live settlement support. */
  readonly supportsSettlement?: boolean;
  readonly version: string;
  /** Reserve a qualified native identity when the backend accepts one on create. */
  reserveSessionID?(): string;
  /** Find a root carrying the exact opaque creation marker on this native instance. */
  findTaskCreateMarker?(
    directory: string,
    marker: string,
    signal: AbortSignal,
  ): Promise<string | undefined>;
  start(sink: HarnessSink): Promise<void>;
  stop(): Promise<void>;
  hydrate?(
    ids: readonly string[],
    signal?: AbortSignal,
    options?: { priority?: HydratePriority },
  ): Promise<void>;
  subscriptions(sessionID: string, count: number, resumed?: boolean): void;
  /** A parent view holds this helper session's subscription without a viewer
   * page read; a reporting adapter delivers its facts itself. */
  holdTranscript?(sessionID: string, held: boolean): void;
  resumeTranscript?(
    sessionID: string,
    position: import("@otk/protocol").TranscriptPosition,
  ): import("@otk/protocol").TranscriptDelta | undefined;
  /** A successful keyed identity read covers every requested key on the
   * current native source. Partial/unavailable reads must fail, not omit. */
  readonly completeIdentityLookup?: true;
  /** Identity reads default to user priority unless their owner is background. */
  identities(
    ids: readonly string[],
    signal?: AbortSignal,
    priority?: SessionIdentityPriority,
    purpose?: "destination",
  ): Promise<SessionIdentity[]>;
  getSession(
    id: string,
    signal?: AbortSignal,
    purpose?: "send" | "destination",
  ): Promise<ContentSession>;
  listSessions(
    input: import("@otk/protocol").SessionListInput,
    signal?: AbortSignal,
  ): Promise<import("./session-lists.ts").SessionListResult>;
  listChildren(id: string, signal?: AbortSignal): Promise<ContentSession[]>;
  listMessages(
    id: string,
    opts: {
      before?: MessageCursor;
      retryRecovery?: boolean;
      foreground?: boolean;
      publish?(page: MessagePage): void;
    },
    signal?: AbortSignal,
  ): Promise<MessagePage>;
  /** Pin the exact archive identities across view retirement, never subscribe. */
  retainArchiveWitness?(
    id: string,
    messageIDs: readonly string[],
  ): import("./content-replay.ts").ArchiveWitness;
  /** Bounded retained history, including rows hidden by a reversible stage.
   * This read must not publish bodies or change live transcript state. */
  snapshotMessages?(
    id: string,
    opts: {
      before?: MessageCursor;
      scope?: import("@otk/protocol").MessageSnapshotScope;
    },
    signal?: AbortSignal,
  ): Promise<MessagePage>;
  createSession(
    input: {
      directory: string;
      title?: string;
      parentID?: string;
      correlation?: import("@otk/protocol").TaskCreateCorrelation;
    },
    operation?: OperationContext,
  ): Promise<ContentSession>;
}
export interface Harness {
  catalogSnapshots?(
    snapshots: import("./directory-catalogs.ts").DirectoryCatalogSnapshots,
  ): void;
  /** Composition injects this plugin's isolated, semantics-free storage before start. */
  storage?(storage: import("./plugin-storage.ts").PluginStorage): void;
  readonly core: HarnessCore;
  readonly capabilities: Readonly<Capabilities>;
  /** In-process only: retain isolated model work for an admitted selection. */
  warmSelectedModels?(
    sessionID: string,
    directory: string,
  ): (() => void) | undefined;
}
export class HarnessError extends FailureCause {
  /** Feature-authored semantic reason; arbitrary/native causes remain separate. */
  constructor(
    readonly code: string,
    message: string,
    facts: FailureFacts = { reason: message },
  ) {
    super(message, facts);
  }
}
