// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionErrorState } from "./errors.ts";
import type { PublicFailure } from "./requests.ts";
import type { HistoryEntry } from "./history.ts";
import type { StreamStamp } from "./transcript.ts";
import type { TaskImageRef } from "./task-images.ts";
/** A concrete hex colour or a semantic role, resolved by the consumer's theme. */
export type AgentColor = `#${string}` | "accent" | "secondary";
export interface ModelRef {
  provider: string;
  model: string;
}
export interface PromptSelection {
  agent?: string;
  model?: ModelRef;
  variant?: string;
}
/** A model selection replaces its variant, including the default (absent) one. */
export function mergePromptSelection<T extends PromptSelection>(
  current: T,
  patch: PromptSelection,
): Omit<T, keyof PromptSelection> & PromptSelection {
  return {
    ...current,
    ...patch,
    ...(patch.model ? { variant: patch.variant } : {}),
  };
}
export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}
export type Inline =
  | { i: "text"; text: string }
  | { i: "strong" | "em" | "del"; inline: Inline[] }
  | { i: "code"; text: string }
  | { i: "link"; href: string; inline: Inline[] }
  | { i: "image"; src: string; alt: string; picture?: TaskImageRef }
  | { i: "break" };
export type Block =
  | { b: "paragraph"; inline: Inline[] }
  | { b: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; inline: Inline[] }
  | { b: "code"; lang?: string; text: string }
  | {
    b: "list";
    ordered: boolean;
    start?: number;
    items: { task?: boolean; checked?: boolean; blocks: Block[] }[];
  }
  | { b: "quote"; blocks: Block[] }
  | {
    b: "table";
    align: ("left" | "center" | "right" | null)[];
    header: Inline[][];
    rows: Inline[][][];
  }
  | { b: "rule" };

/** Prompt text is literal in every transcript; never reparse it as Markdown. */
export function promptTextBlocks(text: string): Block[] {
  return text ? [{ b: "paragraph", inline: [{ i: "text", text }] }] : [];
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: {
    kind: "context" | "add" | "del";
    text: string;
    oldNo?: number;
    newNo?: number;
  }[];
}
export interface FileDiff {
  path?: string;
  oldPath?: string;
  status: "added" | "deleted" | "modified" | "moved" | "unknown";
  additions: number;
  deletions: number;
  hunks: Hunk[];
  diagnostics?: Diagnostic[];
}
/** User-facing results decoded by the native adapter, never model envelopes. */
export type ToolResult =
  | {
    kind: "file";
    text: string;
    lang?: string;
    startLine: number;
    endLine: number;
    totalLines?: number;
    truncated: boolean;
  }
  | {
    kind: "paths";
    paths: string[];
    offset?: number;
    total?: number;
    truncated: boolean;
  }
  | {
    kind: "matches";
    matches: { path: string; line: number; text: string }[];
    truncated: boolean;
  }
  | { kind: "skill"; text: string; directory: string; paths: string[] }
  | { kind: "text"; text: string }
  | { kind: "blocks"; blocks: Block[] };
export interface ToolBase {
  callID: string;
  source?: NativeSource;
  /** Original tool label when a source operation is normalized to a shared kind. */
  sourceName?: string;
  status: "pending" | "running" | "completed" | "error" | "denied";
  title?: string;
  error?: string;
  /** Interpreted result failure, independent of the native lifecycle status. */
  failure?: { message: string };
  /** Ordered nested operations interpreted by the producing harness. */
  children?: ToolCall[];
  time: import("./turn-timing.ts").SegmentTimingEvidence;
  childSessionID?: string;
  /** Native result text, when supplied; structural tools also retain their typed result. */
  output?: string;
  outputContent?: ToolResult;
  selectionIntent?: { agent: string };
  /** True when the server stripped bulky detail fields for a collapsed wire summary;
   * expanding the tool fetches the full part via `session.part`. */
  collapsed?: true;
  /** Approximate UTF-8 byte size of the omitted detail payload when `collapsed` is true. */
  detailBytes?: number;
}
export interface BashCall extends ToolBase {
  tool: "bash";
  command: string;
  description?: string;
  cwd?: string;
  output: string;
  exitCode?: number;
  outputBytes?: number;
  outputTruncated?: boolean;
}
/** Harness/plugin names occupy a separate namespace from typed OTK tools. */
export interface ExternalCall extends ToolBase {
  tool: "external";
  name: string;
  summary: string;
  /** Bounded JSON previews, not necessarily parseable after truncation. */
  input?: string;
  metadata?: string;
  output?: string;
  outputTruncated?: boolean;
}
export interface ReadCall extends ToolBase {
  tool: "read";
  path: string;
  offset?: number;
  limit?: number;
  loaded: string[];
}
export interface SearchCall extends ToolBase {
  tool: "search";
  mode: "glob" | "grep" | "list";
  pattern?: string;
  path?: string;
  matches?: number;
}
export interface FetchCall extends ToolBase {
  tool: "fetch";
  url: string;
  format?: string;
}
// Actual counts belong to the deferred server-owned search feature.
export interface WebSearchCall extends ToolBase {
  tool: "websearch";
  query: string;
  provider?: string;
}
export interface SkillCall extends ToolBase {
  tool: "skill";
  name: string;
}
export interface Diagnostic {
  severity: "error" | "warning" | "info" | "hint";
  line: number;
  col: number;
  message: string;
}
export interface EditCall extends ToolBase {
  tool: "edit";
  path: string;
  files: FileDiff[];
  diagnostics: Diagnostic[];
}
export interface WriteCall extends ToolBase {
  tool: "write";
  path: string;
  content: string;
  lang?: string;
  diagnostics: Diagnostic[];
}
export interface PatchCall extends ToolBase {
  tool: "patch";
  files: FileDiff[];
}
export interface TodoCall extends ToolBase {
  tool: "todo";
  items: Todo[];
}
export interface QuestionCall extends ToolBase {
  tool: "question";
  questions: {
    text: string;
    options: { label: string; description: string }[];
    answer?: string[];
  }[];
}
/** Features can contribute typed tools through declaration merging. */
export interface ToolKinds {
  bash: BashCall;
  todo: TodoCall;
  question: QuestionCall;
  read: ReadCall;
  search: SearchCall;
  fetch: FetchCall;
  websearch: WebSearchCall;
  skill: SkillCall;
  edit: EditCall;
  write: WriteCall;
  patch: PatchCall;
  task: TaskCall;
}
export type ToolCall = ToolKinds[keyof ToolKinds] | ExternalCall;
// File-writing tools preserve server-built hunks and never expose LSP types.
export type FileToolCall = EditCall | WriteCall | PatchCall;
export interface TaskCall extends ToolBase {
  tool: "task";
  agent?: string;
  description: string;
  progress?: import("./transcript.ts").HelperSummary;
  duration?: number;
}
/** Raw display tail at an absolute block slot, not a semantic block. */
export interface PendingMarkdown {
  from: number;
  text: string;
}

/** Features can contribute typed parts without changing a central union. */
export interface PartKinds {
  meta: { kind: "meta"; id: string; source?: NativeSource };
  text: {
    kind: "text";
    id: string;
    source?: NativeSource;
    blocks: Block[];
    pending?: PendingMarkdown;
    synthetic: boolean;
    stream?: StreamStamp;
  };
  reasoning: {
    kind: "reasoning";
    id: string;
    source?: NativeSource;
    title?: string;
    blocks: Block[];
    pending?: PendingMarkdown;
    stream?: StreamStamp;
    time: { start: number; end?: number };
  };
  tool: { kind: "tool"; id: string; call: ToolCall; source?: NativeSource };
  file: {
    kind: "file";
    id: string;
    source?: NativeSource;
    name: string;
    mime: string;
    /** Original display source, when supplied by the backend. */
    url?: string;
    /** The attachment the originating session's image reader can resolve. */
    picture?: TaskImageRef;
    path?: string;
    range?: { start: number; end: number };
  };
  agent: { kind: "agent"; id: string; name: string; source?: NativeSource };
  step: {
    kind: "step";
    id: string;
    source?: NativeSource;
    phase: "start" | "finish";
    tokens?: Tokens;
    cost?: number;
  };
  compaction: {
    kind: "compaction";
    id: string;
    source?: NativeSource;
    /** Provider lifecycle, independent of whether this context is a prompt. */
    status?: "queued" | "running" | "completed" | "failed";
  };
  unknown: {
    kind: "unknown";
    id: string;
    label: string;
    source?: NativeSource;
  };
}
/** Native keys and wording are opaque. Null facts never imply settlement or success. */
export interface ActivityState {
  key: string;
  label: string;
  facts: { active: boolean | null; terminal: boolean | null };
}
export interface ChildRef {
  sessionID: string;
  label: string;
}
export interface ActivityParameter {
  key: string;
  label: string;
  value: string;
  child?: ChildRef;
  entity?: { label: string; sessionID?: string };
}
export type DisclosureCategory =
  | "work"
  | "toolOutput"
  | "reasoning"
  | "fileChanges"
  | "system"
  | "delegation"
  | "outgoing"
  | "compaction"
  | "record"
  | "stepMarkers"
  | "snapshots"
  | "source";
/** A loaded item's native source: an opaque plugin-owned reference that a
 * Source fold reads on demand, plus exact text only for declared content (Copy).
 * Inspection fields exist only while the producing plugin derives the source. */
export interface NativeSource {
  kind: string;
  ref?: string;
  /** Producer-owned exact-source witness, independent of neutral presentation. */
  revision?: string;
  preview?: string;
  bytes?: number;
  truncated?: boolean;
  payload?: string;
}
/** The bounded inspection result a Source fold presents. */
export interface NativeSourceView {
  kind: string;
  preview: string;
  bytes: number;
  truncated: boolean;
}
export interface Activity {
  kindLabel: string;
  /** Low-signal bookkeeping folds into its enclosing frame's category count.
   * Canonical records and their source references are always retained. */
  fold?: boolean;
  /** Producer-owned neutral count wording; kind is opaque to consumers. */
  summary?: { kind: string; noun: string; plural: string };
  /** Producer-owned normal completion; the reply footer owns its presentation.
   * Original facts remain inspectable in the background interval. */
  completion?: { placement: "footer" };
  /** Neutral live-work identity supplied by the harness, never inferred from wording. */
  work?: { kind: "shell" };
  layout: "row" | "boundary";
  /** Records sharing a key form one session boundary (e.g. a marker and its
   * summary). If unset, use the part ID; never infer the key from wording. */
  boundary?: { key: string };
  direction?: "outgoing";
  category: DisclosureCategory;
  state?: ActivityState;
  tone: "normal" | "error";
  title: string;
  /** Independent agent control; title contains only the remaining heading. */
  entity?: { label: string; sessionID?: string };
  detail?: string;
  /** Reported before/after context counts, not a prose fragment. */
  tokenRange?: { from: number; to: number };
  parameters?: ActivityParameter[];
  body?: Block[];
  child?: ChildRef;
  icon?: { name: string; label?: string };
}

/** Read producer-declared work identity without interpreting native metadata,
 * display wording, direction or lifecycle state. */
export function activityWorkKind(
  activity: Activity | undefined,
): NonNullable<Activity["work"]>["kind"] | undefined {
  return activity?.work?.kind;
}

/** Unrecognized harness parts retain their name and bounded data preview. */
export interface ExternalPart {
  kind: "external";
  id: string;
  name: string;
  data?: string;
  activity?: Activity;
  /** Run retry evidence is inspected in Work log, not a transcript record. */
  runAttempt?: true | {
    /** The failed attempt that caused the retry, not the next attempt. */
    number: number;
    cause: string;
  };
  /** Producer-selected failure facts, rendered by the shared failure owner. */
  failure?: PublicFailure;
  source?: NativeSource;
  /** Producer-declared message content: Copy includes `source.payload`.
   * Unset for bookkeeping, which stays visible and inspectable via `source`. */
  content?: boolean;
}
export type Part = PartKinds[keyof PartKinds] | ExternalPart;
/** Host attribution, independent of the harness's synthetic context kinds. */
export interface PluginPromptOrigin {
  kind: "plugin";
  source: "builtin" | "user";
  pluginId: string;
  label: string;
}
export interface PeerPromptOrigin {
  kind: "peer";
  senderSessionID: string;
  label: string;
  messageKind: "message" | "handoff";
  idempotencyKey?: string;
}
export type PromptOrigin = PluginPromptOrigin | PeerPromptOrigin;
/** Attribution survives serialization without changing prompt identity. */
export function samePromptOrigin(
  a: UserMessage["origin"],
  b: UserMessage["origin"],
): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case "plugin":
      return b.kind === "plugin" && a.source === b.source &&
        a.pluginId === b.pluginId && a.label === b.label;
    case "peer":
      return b.kind === "peer" && a.senderSessionID === b.senderSessionID &&
        a.label === b.label && a.messageKind === b.messageKind &&
        a.idempotencyKey === b.idempotencyKey;
  }
}
export interface UserMessage {
  id: string;
  sessionID: string;
  role: "user";
  source?: NativeSource;
  /** An inbox item is durable input, not yet a committed transcript prompt. */
  inbox?: { delivery: import("./rpc.ts").PromptDelivery };
  /** Provider chronology; IDs and copied timestamps need not be ordered. */
  sourceOrder?: number;
  /** String kinds are context, not prompts. Plugin attribution is a real prompt. */
  origin?:
    | "synthetic"
    | "system"
    | "skill"
    | "shell"
    | "compaction"
    | "external"
    | PromptOrigin;
  time: { created: number };
  agent?: string;
  agentColor?: AgentColor;
  model?: ModelRef;
  variant?: string;
  parts: Part[];
}
/** A verdict from the harness, attached to a causal turn, not a tool verdict. */
export type RunStatus =
  & {
    turnID: string;
    at: number;
  }
  & (
    | { state: "running" | "done" }
    | { state: "retrying"; attempt: number; cause: string }
    | { state: "failed"; cause: string; failure?: PublicFailure }
  );

export interface AssistantMessage {
  /** Native settlement is a fact even when its exact clock was lost. */
  terminal?: boolean;
  outcomeTime?: import("./outcome-time.ts").OutcomeTime;
  id: string;
  sessionID: string;
  role: "assistant";
  source?: NativeSource;
  sourceOrder?: number;
  runStatus?: RunStatus;
  time: { created: number; completed?: number; lastOutput?: number };
  agent: string;
  agentColor?: AgentColor;
  replyTo?: string;
  /** Absent when the native reply did not report model attribution. */
  model?: ModelRef;
  tokens: import("./digest.ts").ReportedTokens;
  cost: number | null;
  error?: { kind: string; message: string };
  interrupted: boolean;
  parts: Part[];
}
/** A native action boundary, independent of prompt/recall/queue identity. */
export interface RevertBoundary {
  messageID: string;
}
export interface ContextMessage {
  id: string;
  sessionID: string;
  role: "context";
  outcomeTime?: import("./outcome-time.ts").OutcomeTime;
  /** Native turn association, without making a context record a prompt anchor. */
  replyTo?: string;
  /** Pending native inbox control item (`compaction` or `move`), not yet executed. */
  inbox?: { delivery: import("./rpc.ts").PromptDelivery };
  sourceOrder?: number;
  runStatus?: RunStatus;
  source?: NativeSource;
  time: { created: number };
  parts: Part[];
  revert?: RevertBoundary;
}
export type Message = UserMessage | AssistantMessage | ContextMessage;
/** True when a transcript message is a pending native inbox entry (`user` or queued control `context`). */
export function isPendingInboxMessage(
  message: Message | undefined,
): message is (UserMessage | ContextMessage) & {
  inbox: { delivery: import("./rpc.ts").PromptDelivery };
} {
  return !!message &&
    (message.role === "user" || message.role === "context") &&
    message.inbox !== undefined;
}
/** Settlement is independent of whether its exact native clock survived. */
export function isAssistantTerminal(message: Message): boolean {
  return message.role === "assistant" &&
    (message.terminal === true || message.time.completed !== undefined);
}
export function isRealPrompt<
  T extends Pick<Message, "role"> & { origin?: UserMessage["origin"] },
>(message: T): message is T & { role: "user" } {
  return message.role === "user" && typeof message.origin !== "string";
}
export function compareMessages(a: Message, b: Message): number {
  return a.sourceOrder !== undefined && b.sourceOrder !== undefined
    ? a.sourceOrder - b.sourceOrder || a.id.localeCompare(b.id)
    : a.time.created - b.time.created || a.id.localeCompare(b.id);
}
export interface ContentSession {
  hierarchy?: import("./session-hierarchy.ts").SessionHierarchyNode;
  id: string;
  owner?: string;
  ownerKind?: import("./programs.ts").ExecutionOwnerKind;
  ownerSource?: string;
  directory: string;
  title: string;
  parentID?: string;
  projectID: string;
  time: { created: number; updated: number };
  archived: boolean;
  selection?: PromptSelection;
  revert?: RevertInfo;
  revertCommitted?: RevertCommit;
  error?: string;
  errorState?: SessionErrorState;
  /** Optional read failures that do not invalidate the session or transcript. */
  notices?: import("./requests.ts").PublicFailure[];
}
/** Native confirmation, not a deduction from a missing stage or message. */
export interface RevertCommit {
  boundaryID: string;
  at: number;
}
export interface RevertedPrompt {
  messageID: string;
  time: number;
  preview: string;
}
export interface RevertInfo {
  boundaryID: string;
  /** Exact native order of the boundary message, if known. */
  sourceOrder?: number;
  /** Fixed in native order when the boundary is staged. Never a live tail scan. */
  messageIDs: string[];
  files: { path?: string; additions: number; deletions: number }[];
  /** Boundary prompt content; attachments retain metadata-only history refs. */
  prompt?: HistoryEntry;
}
export interface PermissionOption {
  id: string;
  label: string;
  /** Known: allow_once, allow_always, reject_once, reject_always. */
  kind: string;
}
export interface PermissionRequest {
  id: string;
  sessionID: string;
  kind: string;
  title: string;
  patterns: string[];
  alwaysPatterns: string[];
  /** Ordered choices from this request's adapter. IDs are opaque. */
  options: readonly PermissionOption[];
  detail: PermissionDetail;
  toolCall?: string;
  time: number;
}
export type PermissionDetail =
  | { kind: "bash"; command: string; cwd?: string }
  | { kind: "edit"; files: FileDiff[] }
  | { kind: "generic"; summary: string };
export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  priority?: string;
}
export type ContentOp =
  | { op: "session.selection"; selection: PromptSelection }
  | { op: "stream.reconcile" }
  | {
    op: "stream.recovery";
    messageID: string;
    partID: string;
    generation: number;
    state: "recovering" | "ready" | "unavailable";
  }
  | {
    op: "task.progress";
    messageID: string;
    partID: string;
    childSessionID: string;
    summary: import("./transcript.ts").HelperSummary;
  }
  | { op: "agent.colors"; colors: Record<string, AgentColor> }
  | { op: "session.error"; error?: string; errorState?: SessionErrorState }
  | { op: "question.upsert"; request: QuestionRequest }
  | { op: "question.remove"; requestID: string; sessionID: string }
  | { op: "form.upsert"; request: import("./forms.ts").FormRequest }
  | { op: "form.remove"; requestID: string }
  | {
    op: "session.revert";
    boundaryID?: string;
    messageIDs: string[];
    files: RevertInfo["files"];
    prompt?: HistoryEntry;
  }
  | ({ op: "session.revert.committed" } & RevertCommit)
  | {
    op: "message.upsert";
    message:
      Message; /** A producer-observed new attempt of this same message. */
    restart?: boolean;
  }
  | { op: "message.remove"; messageID: string }
  | { op: "message.clock"; messageID: string; lastOutput: number }
  | { op: "part.upsert"; messageID: string; part: Part; lastOutput?: number }
  | {
    op: "part.blocks";
    messageID: string;
    partID: string;
    from: number;
    blocks: Block[];
    pending?: PendingMarkdown;
    stream: StreamStamp;
    baseVersion: number;
    lastOutput?: number;
  }
  | { op: "part.remove"; messageID: string; partID: string }
  | { op: "permission.upsert"; request: PermissionRequest }
  | { op: "permission.remove"; requestID: string; sessionID: string }
  | { op: "todo.set"; items: Todo[] }
  | { op: "diff.set"; files: FileDiff[] };
/** Identity/revision contract shared by sealed pages, indexed clients and standalone reducers. */
export function withHelperProgress(
  part: Part,
  child: string,
  summary: import("./transcript.ts").HelperSummary,
): Part {
  if (
    part.kind !== "tool" || part.call.tool !== "task" ||
    part.call.childSessionID !== child ||
    (part.call.progress?.revision ?? -1) >= summary.revision
  ) return part;
  return { ...part, call: { ...part.call, progress: summary } };
}
export type PermissionOp = Extract<
  ContentOp,
  { op: "permission.upsert" | "permission.remove" }
>;
export function isPermissionOp(op: ContentOp): op is PermissionOp {
  return op.op === "permission.upsert" || op.op === "permission.remove";
}
export interface QuestionRequest {
  toolSource?: import("./pending-reply.ts").ReplyToolSource;
  id: string;
  sessionID: string;
  questions: {
    header?: string;
    text: string;
    options: { label: string; description?: string }[];
    multiple: boolean;
    custom: boolean;
  }[];
}
export function isAttentionOp(op: ContentOp): boolean {
  return isPermissionOp(op) || op.op === "question.upsert" ||
    op.op === "question.remove" || op.op === "form.upsert" ||
    op.op === "form.remove";
}
