// SPDX-License-Identifier: LGPL-3.0-only
import type { ContractFailure } from "./failure.ts";
import type {
  ActivityFact,
  DeliveryFact,
  MessageFact,
  NativeDirectoryFact,
  NativeProjectFact,
  PartFact,
  RequestFact,
  RequestKind,
  SessionFact,
  SessionStateFact,
  WorkspaceFact,
} from "./facts.ts";
import type { SessionID } from "./ids.ts";
import type { LifecycleFacts } from "./lifecycle.ts";
import type { InstanceStatus, OpenValue } from "./values.ts";

/** Design section 2, draft 9 A7: opaque stream ID, fenced to one start. */
export type StreamID = string;

/** Design sections 2.2, 2.4 and 2.5: only current can certify completeness. */
export type ReportAuthority = OpenValue<"current" | "stale" | "unknown">;

/** Draft 9 G12: lowercase dotted segments; replacements add a numeric suffix to the last segment. */
export type ReportedCapabilityName = string & {
  readonly __capabilityName?: never;
};

/** Design section 2: optional diagnostic label. @implementedBy adapter */
export interface ReportOpenInput {
  label?: string;
  /** This opens a new native instance epoch within the current adapter start. */
  instanceRestarted?: true;
}

/** Design section 2: the only result returned by the port. @implementedBy otk */
export interface ReportOpenResult {
  stream: StreamID;
}

/** Design section 2: end one stream. @implementedBy adapter */
export interface ReportCloseInput {
  stream: StreamID;
}

/** Design section 2.1: facts about the current start. @implementedBy adapter */
export interface StatusReport {
  state?: InstanceStatus;
  problem?: ContractFailure | null;
  capabilities?: readonly ReportedCapabilityName[];
  /** Request event feeds, independent of callable capability declarations. */
  requestFeeds?: readonly ReportedCapabilityName[];
  lifecycle?: LifecycleFacts;
  runtimeVersion?: string;
  readerSetupChanged?: true;
  appliedSettings?: string[];
  changed?: OpenValue<"providers" | "catalogs.directory">[];
}

/** Design section 2.2: an inventory scope. @implementedBy adapter */
export interface SessionScope {
  workspace?: WorkspaceFact;
  parentID?: SessionID;
}

/** Design section 2.2: exhaustive only at current authority. @implementedBy adapter */
export interface SessionsComplete {
  scope: SessionScope;
  ids: SessionID[];
  authority: ReportAuthority;
}

/** Design section 2.2: inventory and ambient activity. @implementedBy adapter */
export interface SessionsReport {
  stream: StreamID;
  upsert?: SessionFact[];
  remove?: SessionID[];
  complete?: SessionsComplete;
  activity?: ActivityFact[];
  /** Current means activity lists every non-idle session of this instance. */
  activityComplete?: { authority: ReportAuthority };
  bootstrapped?: true;
}

/** Design section 2.3: a complete in-stream cut. @implementedBy adapter */
export interface TranscriptSnapshot {
  messages: MessageFact[];
  /** Addendum 4: true covers the whole session; otherwise this is its tail. */
  complete?: boolean;
}

/** Design section 2.3: one part identity within a message. @implementedBy adapter */
export interface TranscriptPartKey {
  message: string;
  part: string;
}

/** Design section 2.3: full transcript values. @implementedBy adapter */
export interface TranscriptUpsert {
  messages?: MessageFact[];
  parts?: { message: string; part: PartFact }[];
}

/** Design section 2.3: proven removals. @implementedBy adapter */
export interface TranscriptRemove {
  messages?: string[];
  parts?: TranscriptPartKey[];
}

/** Design section 2.3: appends carry raw text and a character offset. @implementedBy adapter */
export interface TranscriptAppend extends TranscriptPartKey {
  offset: number;
  text: string;
}

/** Design section 2.3: omit the boundary if all is unreliable. @implementedBy adapter */
export interface TranscriptInvalid {
  from?: string;
  kind?: OpenValue<"edit" | "tail" | "compaction">;
}

/** Native reply timing corrected independently of the message body. @implementedBy adapter */
export interface TranscriptClockFact {
  message: string;
  lastOutput: number;
}

/** Design section 2.3: updates for one session on one stream. @implementedBy adapter */
export interface TranscriptReport {
  stream: StreamID;
  session: SessionID;
  snapshot?: TranscriptSnapshot;
  upsert?: TranscriptUpsert;
  remove?: TranscriptRemove;
  append?: TranscriptAppend[];
  ended?: TranscriptPartKey[];
  /** Native completion of individual replies, not of their enclosing session. */
  endedReplies?: string[];
  final?: {
    key: TranscriptPartKey;
    text: string;
    kind?: OpenValue<"text" | "reasoning">;
  }[];
  clocks?: TranscriptClockFact[];
  /** Native reply timing or interactive step coverage changed outside this cut. */
  metadataIncomplete?: true;
  /** Native bodies changed even though their full values are not available. */
  changed?: string[];
  /** The native producer observed a gap for these exact body parts. */
  repair?: TranscriptPartKey[];
  state?: SessionStateFact;
  invalid?: TranscriptInvalid;
  delivered?: DeliveryFact[];
}

/** One contiguous range of a session's native durable event sequence whose
 * transcript effects the adapter has already reported on this stream.
 * @implementedBy adapter */
export interface TranscriptSequenceReport {
  stream: StreamID;
  session: SessionID;
  from: number;
  through: number;
}

/** Design section 2.4: an in-stream cut, not a pulled list. @implementedBy adapter */
export interface RequestsComplete {
  ids: string[];
  authority: ReportAuthority;
  /** When omitted, the original stream-wide request cut applies. */
  kind?: RequestKind;
}

/** Design section 2.4: ambient pending requests. @implementedBy adapter */
export interface RequestsReport {
  stream: StreamID;
  session: SessionID;
  upsert?: RequestFact[];
  remove?: string[];
  /** Restricts a removal to one view; omission removes all views of each ID. */
  view?: OpenValue<"form" | "question">;
  complete?: RequestsComplete;
}

/** Draft 9 A7: request changes for a location without a session. @implementedBy adapter */
export interface LocationRequestsReport {
  stream: StreamID;
  directory: string;
  upsert?: RequestFact[];
  remove?: string[];
  complete?: RequestsComplete;
}

/** Design section 2.5: native project inventory. @implementedBy adapter */
export interface ProjectsReport {
  stream: StreamID;
  upsert?: NativeProjectFact[];
  authority?: ReportAuthority;
  origin?: OpenValue<"event" | "edit">;
  directories?: {
    items: NativeDirectoryFact[];
    complete?: { authority: ReportAuthority };
  };
  /** When present, directory completeness applies only to these directories. */
  directoryScope?: string[];
}

/** Design section 2, draft 9 A7: one-way, synchronous reports; never throws.
 * @implementedBy otk
 */
export interface ReportPort {
  open(input: ReportOpenInput): ReportOpenResult;
  close(input: ReportCloseInput): void;
  status(input: StatusReport): void;
  sessions(input: SessionsReport): void;
  transcript(input: TranscriptReport): void;
  /** Optional: adapters without durable sequences never call it. */
  transcriptSequence?(input: TranscriptSequenceReport): void;
  requests(input: RequestsReport): void;
  requestsAtLocation?(input: LocationRequestsReport): void;
  projects(input: ProjectsReport): void;
}
