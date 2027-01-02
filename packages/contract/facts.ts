// SPDX-License-Identifier: LGPL-3.0-only
import type { ContractFailure } from "./failure.ts";
import type { PublicFailureFact, SessionFailureFact } from "./failure.ts";
import type { SessionID } from "./ids.ts";
import type { ReportAuthority } from "./report.ts";
import type { OpenValue, WorkspaceKind } from "./values.ts";

/** Design section 3, draft 9 G8: namespaced opaque data, at most 4 KiB. */
export type FactExtension = Readonly<Record<string, unknown>>;

/** Design section 3, draft 9 A5: unknown workspace kinds remain opaque.
 * @implementedBy adapter
 */
export interface WorkspaceFact {
  kind: WorkspaceKind;
  /** Required by the directory kind; a path in the session's place. */
  path?: string;
  ext?: FactExtension;
}

/** Design section 3, draft 9 A14. @implementedBy adapter */
export interface ModelFact {
  provider?: string;
  model: string;
}

/** Design section 3: effective native prompt selection. @implementedBy adapter */
export interface SelectionFact {
  agent?: string;
  model?: ModelFact;
  variant?: string;
  ext?: FactExtension;
}

/** Design section 3, draft 9 A5: native session values only. @implementedBy adapter */
export interface SessionFact {
  id: SessionID;
  workspace?: WorkspaceFact;
  title?: string;
  parentID?: SessionID;
  nativeProject?: string;
  creationKey?: string;
  created?: number;
  updated?: number;
  archived?: boolean;
  checkoutRoot?: string;
  agent?: string;
  selection?: SelectionFact;
  revert?: RevertFact;
  revertCommitted?: { boundaryID: string; at: number };
  error?: string;
  failure?: SessionFailureFact;
  /** Nonfatal observations from reading this session. */
  notices?: readonly PublicFailureFact[];
  /** Omission retains evidence; a named value is explicitly withdrawn. */
  cleared?: OpenValue<"failure">[];
  activity?: ActivityFact;
  activityAuthority?: ReportAuthority;
  retry?: { attempt: number; message: string; next: number };
  ext?: FactExtension;
}

/** Design section 2.2: unknown activity is not a terminal verdict. */
export type ActivityState = OpenValue<"busy" | "idle" | "retrying" | "ended">;

/** Design section 2.2: unknown outcomes do not prove settlement. */
export type ActivityOutcome = OpenValue<"idle" | "error" | "aborted">;

/** Positive native evidence; missing keys are not proof of absence unless fresh.
 * @implementedBy adapter
 */
export interface WorkEvidenceFact {
  keys: readonly string[];
  fresh: boolean;
  shellsComplete?: boolean;
  terminalShells?: readonly string[];
  items?: readonly {
    id: string;
    kind: OpenValue<"shell" | "execution">;
    label: string;
    title: string;
    startedAt?: number;
    command?: string;
    stalledSince?: number;
  }[];
}

/** A native completion watermark and the outcome of that exact run.
 * @implementedBy adapter
 */
export interface TerminalEvidenceFact {
  terminal: number;
  runID?: string;
  outcome?: OpenValue<"succeeded" | "failed" | "interrupted">;
  origin?: OpenValue<"live" | "historical">;
  observedLive?: boolean;
  acknowledgement?: { terminal: number; runID: string } | null;
  failure?: PublicFailureFact;
}

/** A parent's native receipt for this exact child run, not a user's acknowledgement.
 * @implementedBy adapter
 */
export interface DeliveryReceiptFact {
  parentID: SessionID;
  receipt: string;
  terminal: number;
  runID?: string;
}

/** Design section 2.2: ambient or terminal session activity. @implementedBy adapter */
export interface ActivityFact {
  session: SessionID;
  state: ActivityState;
  at?: number;
  reply?: string;
  attempt?: number;
  cause?: string;
  /** Present for ended activity. */
  outcome?: ActivityOutcome;
  work?: WorkEvidenceFact;
  inputs?: WorkEvidenceFact;
  permissions?: WorkEvidenceFact;
  completion?: {
    pending: string[];
    continuation?: string[];
    confirmed?: number;
  };
  terminal?: TerminalEvidenceFact;
  delivered?: DeliveryReceiptFact;
  /** Omitted evidence is retained; these named values are explicitly withdrawn. */
  withdrawn?: OpenValue<"delivered" | "completion">[];
  ext?: FactExtension;
}

/** Design section 3: native source is opaque to OTK. @implementedBy adapter */
export interface NativeSourceFact {
  kind: string;
  ref?: string;
  revision?: string;
  preview?: string;
  bytes?: number;
  truncated?: boolean;
  payload?: string;
}

/** Design section 3: reported usage, not measured by OTK. @implementedBy adapter */
export interface TokenFact<N = number | null> {
  input: N;
  output: N;
  reasoning: N;
  cache: { read: N; write: N };
}

/** Design section 3: native timing without OTK's outcome clock. @implementedBy adapter */
export interface MessageTimeFact {
  created: number;
  completed?: number;
  firstOutput?: number;
  lastOutput?: number;
}

/** Design section 3: unrecognized roles remain opaque. */
export type MessageRole = OpenValue<"user" | "assistant" | "context">;

/** Design section 3: unknown origins are not prompt anchors. */
export type MessageOrigin = OpenValue<
  "synthetic" | "system" | "skill" | "shell" | "compaction" | "external"
>;

/** Design section 3: unknown states are not verdicts. @implementedBy adapter */
export interface RunStatusFact {
  turnID: string;
  at: number;
  state: OpenValue<"running" | "done" | "retrying" | "failed">;
  attempt?: number;
  cause?: string;
  failure?: ContractFailure;
  ext?: FactExtension;
}

/** A native outcome instant, independent of measured execution time. @implementedBy adapter */
export type OutcomeTimeFact =
  | {
    state: "known";
    at: number;
    source: "completed" | "error" | "part" | "event";
  }
  | { state: "unknown"; reason: string };

/** Design section 3: roles and full native message values. @implementedBy adapter */
export interface MessageFact {
  id: string;
  role: MessageRole;
  source?: NativeSourceFact;
  sourceOrder?: number;
  origin?: MessageOrigin;
  time: MessageTimeFact;
  outcomeTime?: OutcomeTimeFact;
  agent?: string;
  model?: ModelFact;
  variant?: string;
  terminal?: boolean;
  replyTo?: string;
  runStatus?: RunStatusFact;
  runFailure?: PublicFailureFact;
  tokens?: TokenFact;
  cost?: number | null;
  error?: { kind: string; message: string };
  interrupted?: boolean;
  parts: PartFact[];
  revert?: { messageID: string };
  correlation?: string;
  /** Native inbox admission, not yet a committed transcript prompt. */
  deliveryMode?: OpenValue<"queue" | "steer">;
  /** Optional adapter revision for full values crossing streams (A7 rule 3). */
  revision?: string;
  questions?: QuestionStepFact;
  ext?: FactExtension;
}

/** Native model-step evidence for grouping historical question calls. @implementedBy adapter */
export interface QuestionStepFact {
  messageID: string;
  turnID: string;
  timing: QuestionStepTimingFact;
  /** Call order within the native response. */
  questions: readonly { callID: string; askedAt?: number }[];
}

/** Native step clocks and their evidence, not observed execution time. @implementedBy adapter */
export interface QuestionStepTimingFact {
  start: number;
  end?: number;
  terminal: boolean;
  source: string;
  busy: { start: number; end: number }[];
  waits: { start: number; end: number }[];
  unknown?: "migration" | "missing-end" | "incomplete-evidence";
  explanation?: string;
}

/** Native reply coverage, which can extend beyond the acquired bodies. @implementedBy adapter */
export interface ReplyRangeFact {
  turnID: string;
  firstID?: string;
  lastID?: string;
  complete: boolean;
}

/** Design section 3, draft 9 G4: unknown part kinds render generically. */
export type PartKind = OpenValue<
  | "meta"
  | "text"
  | "reasoning"
  | "tool"
  | "file"
  | "agent"
  | "step"
  | "compaction"
  | "unknown"
  | "external"
>;

/** Design section 3: full native part (no blocks, pending tail or stream stamp).
 * @implementedBy adapter
 */
export interface PartFact {
  kind: PartKind;
  id: string;
  source?: NativeSourceFact;
  text?: string;
  links?: SessionID[];
  synthetic?: boolean;
  title?: string;
  time?: { start: number; end?: number };
  call?: ToolCallFact;
  name?: string;
  mime?: string;
  url?: string;
  picture?: { messageID: string; partID: string };
  path?: string;
  range?: { start: number; end: number };
  phase?: OpenValue<"start" | "finish">;
  tokens?: TokenFact<number>;
  cost?: number;
  status?: OpenValue<"queued" | "running" | "completed" | "failed">;
  label?: string;
  data?: string;
  activity?: ExternalActivityFact;
  runAttempt?: true | { number: number; cause: string };
  failure?: ContractFailure;
  publicFailure?: PublicFailureFact;
  content?: boolean;
  revision?: string;
  ext?: FactExtension;
}

/** Design section 3: producer-selected presentation facts, with a raw body.
 * @implementedBy adapter
 */
export interface ExternalActivityFact {
  kindLabel: string;
  fold?: boolean;
  summary?: { kind: string; noun: string; plural: string };
  completion?: { placement: OpenValue<"footer"> };
  work?: { kind: OpenValue<"shell"> };
  layout: OpenValue<"row" | "boundary">;
  boundary?: { key: string };
  direction?: OpenValue<"outgoing">;
  category: OpenValue<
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
    | "source"
  >;
  state?: {
    key: string;
    label: string;
    facts: { active: boolean | null; terminal: boolean | null };
  };
  tone: OpenValue<"normal" | "error">;
  title: string;
  entity?: { label: string; sessionID?: SessionID };
  detail?: string;
  tokenRange?: { from: number; to: number };
  parameters?: ActivityParameterFact[];
  body?: string;
  /** Separate native action links shown after the body. */
  bodyLinks?: ActivityBodyLinkFact[];
  child?: ChildFact;
  icon?: { name: string; label?: string };
}

/** A labelled link independent of raw body markup. @implementedBy adapter */
export interface ActivityBodyLinkFact {
  href: string;
  label: string;
}

/** Design section 3: link to a native child. @implementedBy adapter */
export interface ChildFact {
  sessionID: SessionID;
  label: string;
}

/** Design section 3. @implementedBy adapter */
export interface ActivityParameterFact {
  key: string;
  label: string;
  value: string;
  child?: ChildFact;
  entity?: { label: string; sessionID?: SessionID };
}

/** Design section 3, draft 9 G4: unknown tool kinds render generically. */
export type ToolKind = OpenValue<
  | "bash"
  | "todo"
  | "question"
  | "read"
  | "search"
  | "fetch"
  | "websearch"
  | "skill"
  | "edit"
  | "write"
  | "patch"
  | "task"
  | "external"
>;

/** Design section 3: unknown tool status is not settlement. */
export type ToolStatus = OpenValue<
  "pending" | "running" | "completed" | "error" | "denied"
>;

/** Design section 3: common and kind-specific native tool facts (no progress).
 * @implementedBy adapter
 */
export interface ToolCallFact {
  kind: ToolKind;
  callID: string;
  source?: NativeSourceFact;
  sourceName?: string;
  status: ToolStatus;
  title?: string;
  error?: string;
  failure?: { message: string };
  children?: ToolCallFact[];
  time: { start?: number; end?: number; waitsForUser?: boolean };
  childSessionID?: SessionID;
  output?: string;
  outputContent?: ToolResultFact;
  selectionIntent?: { agent: string };
  command?: string;
  description?: string;
  cwd?: string;
  exitCode?: number;
  outputBytes?: number;
  outputTruncated?: boolean;
  name?: string;
  summary?: string;
  input?: string;
  metadata?: string;
  path?: string;
  offset?: number;
  limit?: number;
  loaded?: string[];
  mode?: OpenValue<"glob" | "grep" | "list">;
  pattern?: string;
  matches?: number;
  url?: string;
  format?: string;
  query?: string;
  provider?: string;
  files?: FileDiffFact[];
  diagnostics?: DiagnosticFact[];
  content?: string;
  lang?: string;
  items?: TodoFact[];
  questions?: {
    text: string;
    options: QuestionOptionFact[];
    answer?: string[];
  }[];
  agent?: string;
  duration?: number;
  ext?: FactExtension;
}

/** One raw item in a native tool result. @implementedBy adapter */
export interface ToolResultItemFact {
  kind: OpenValue<"text" | "file">;
  text?: string;
  /** Absent means literal. */
  format?: OpenValue<"markdown" | "literal">;
  uri?: string;
  name?: string;
  mime?: string;
  /** Present when the adapter can serve the exact image through images. */
  picture?: { messageID: string; partID: string };
  ext?: FactExtension;
}

/** Design section 3: tool results use raw text instead of pre-rendered blocks.
 * @implementedBy adapter
 */
export interface ToolResultFact {
  kind: OpenValue<"file" | "paths" | "matches" | "skill" | "text" | "blocks">;
  text?: string;
  items?: ToolResultItemFact[];
  lang?: string;
  startLine?: number;
  endLine?: number;
  totalLines?: number;
  truncated?: boolean;
  paths?: string[];
  offset?: number;
  total?: number;
  matches?: { path: string; line: number; text: string }[];
  directory?: string;
}

/** Design sections 2.3 and 3. @implementedBy adapter */
export interface DiagnosticFact {
  severity: OpenValue<"error" | "warning" | "info" | "hint">;
  line: number;
  col: number;
  message: string;
}

/** Design sections 2.3 and 3. @implementedBy adapter */
export interface FileDiffFact {
  path?: string;
  oldPath?: string;
  status: OpenValue<"added" | "deleted" | "modified" | "moved" | "unknown">;
  additions: number;
  deletions: number;
  hunks: {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: {
      kind: OpenValue<"context" | "add" | "del">;
      text: string;
      oldNo?: number;
      newNo?: number;
    }[];
  }[];
  diagnostics?: DiagnosticFact[];
}

/** Design section 2.3. @implementedBy adapter */
export interface TodoFact {
  content: string;
  status: OpenValue<"pending" | "in_progress" | "completed" | "cancelled">;
  priority?: string;
}

/** Design sections 2.3 and 3: native staged revert and original prompt.
 * @implementedBy adapter
 */
export interface RevertFact {
  boundaryID?: string;
  /** Exact native order of the boundary message, if known. */
  sourceOrder?: number;
  messageIDs: string[];
  files: { path?: string; additions: number; deletions: number }[];
  prompt?: PromptHistoryFact;
}

/** Design section 3. @implementedBy adapter */
export interface PromptHistoryFact {
  /** Exact native prompt identity for host attribution/exclusion. */
  messageID?: string;
  input: string;
  mode: OpenValue<"normal" | "shell">;
  parts: PromptPartFact[];
  time: number;
}

/** Design section 3: native prompt attachments and mentions. @implementedBy adapter */
export interface PromptPartFact {
  kind: OpenValue<"text" | "agent" | "file">;
  text?: string;
  name?: string;
  mime?: string;
  source?: OpenValue<"upload" | "history" | "resource" | "path">;
  dataBase64?: string;
  uri?: string;
  server?: string;
  messageID?: string;
  partID?: string;
  path?: string;
  range?: { start: number; end: number };
  label?: string;
  size?: number;
  sidecarID?: string;
  mention?: { start: number; end: number; text: string };
  /** Start-only range: without `range`, read from this line to the end. */
  from?: number;
}

/** Design section 2.3: only supplied state fields replace their values.
 * @implementedBy adapter
 */
export interface SessionStateFact {
  selection?: SelectionFact;
  /** Structured diagnostic state on the same timeline as transcript updates. */
  failure?: SessionFailureFact;
  revert?: RevertFact;
  /** Named removals; omitted values otherwise keep their current state. */
  cleared?: OpenValue<"revert">[];
  revertCommitted?: { boundaryID: string; at: number };
  todos?: TodoFact[];
  diff?: FileDiffFact[];
  ext?: FactExtension;
}

/** Design section 2.3, draft 9 A11: native delivery without OTK proof state.
 * @implementedBy adapter
 */
export interface DeliveryFact {
  correlation: string;
  message: string;
  /** Unknown values prove no delivery transition. */
  state: OpenValue<"accepted" | "queued" | "started">;
  ext?: FactExtension;
}

/** Design section 2.4: unknown kinds go to existing generic request handling. */
export type RequestKind = OpenValue<"permission" | "question" | "form">;

/** Design sections 2.4 and 3, draft 9 A13: auto-policy acts only on known kinds.
 * @implementedBy adapter
 */
export interface ApprovalOptionFact {
  id: string;
  label: string;
  kind: OpenValue<
    "allow_once" | "allow_always" | "reject_once" | "reject_always"
  >;
}

/** Design section 3. @implementedBy adapter */
export interface QuestionOptionFact {
  label: string;
  description?: string;
}

/** Design section 3. @implementedBy adapter */
export interface QuestionFact {
  header?: string;
  text: string;
  options: QuestionOptionFact[];
  multiple: boolean;
  custom: boolean;
}

/** Design section 3: unknown field types have a generic text fallback.
 * @implementedBy adapter
 */
export interface FormFieldFact {
  key: string;
  title?: string;
  description?: string;
  type: OpenValue<
    "string" | "number" | "integer" | "boolean" | "multiselect" | "external"
  >;
  required?: boolean;
  hidden?: boolean;
  when?: {
    key: string;
    op: OpenValue<"eq" | "neq">;
    value: string | number | boolean;
  }[];
  format?: OpenValue<"email" | "uri" | "date" | "date-time">;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  placeholder?: string;
  default?: string | number | boolean | string[];
  options?: { value: string; label: string; description?: string }[];
  custom?: boolean;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  url?: string;
}

/** Design sections 2.4 and 3: native request ID within the reporting instance.
 * @implementedBy adapter
 */
export interface RequestFact {
  kind: RequestKind;
  id: string;
  /** Native permission category, separate from the report discriminator. */
  permissionKind?: string;
  title?: string;
  patterns?: string[];
  alwaysPatterns?: string[];
  detail?:
    | { kind: "bash"; command: string; cwd?: string }
    | { kind: "edit"; files: FileDiffFact[] }
    | { kind: "generic"; summary: string };
  toolCall?: string;
  time?: number;
  options?: ApprovalOptionFact[];
  questions?: QuestionFact[];
  owner?: { kind: OpenValue<"session" | "location">; directory?: string };
  ownerSessionID?: SessionID;
  presentation?: OpenValue<"question">;
  questionID?: string;
  directory?: string;
  fields?: FormFieldFact[];
  fresh?: boolean;
  ext?: FactExtension;
}

/** Design section 2.5: native inventory, never Git evidence. @implementedBy adapter */
export interface NativeProjectFact {
  id: string;
  name?: string;
  color?: string;
  updated?: number;
  directories?: string[];
  topology?: string;
  ext?: FactExtension;
}

/** Native location identity, independent of Git inference or OTK placement.
 * @implementedBy adapter
 */
export interface NativeDirectoryIdentityFact {
  source: string;
  repoID: string;
  canonicalRoot?: string;
  recordedRoot?: string | null;
  inventory?: readonly {
    directory: string;
    kind: OpenValue<"checkout" | "worktree" | "unknown">;
  }[];
}

/** Exact directory population; zero positively proves an empty scope.
 * @implementedBy adapter
 */
export interface NativeDirectoryFact {
  directory: string;
  sessions: number;
  /** Population is unknown; ignore sessions and updated, but retain identity. */
  populationUnknown?: true;
  updated?: number;
  owners: string[];
  identity?: NativeDirectoryIdentityFact[];
  ext?: FactExtension;
}
