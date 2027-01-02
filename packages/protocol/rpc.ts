// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AgentColor,
  ContentSession,
  ModelRef,
  PermissionRequest,
  QuestionRequest,
} from "./content.ts";
import type { HistoryEntry } from "./history.ts";
import type { AdapterRpcMethods } from "./adapters.ts";
import type { Preferences } from "./prefs.ts";
import type { InboxRpcMethods } from "./inbox.ts";
import type { LayoutRpcMethods } from "./preferences/layout.ts";
import type { ModelsRpcMethods } from "./models.ts";
import type { UsageRpcMethods } from "./usage.ts";
import type { StorageUsageRpcMethods } from "./storage-usage.ts";
import type { SourceRpcMethods } from "./native-source.ts";
import type { ApprovalRpcMethods } from "./approvals.ts";
import type { SessionActionsRpcMethods } from "./capabilities/session-actions.ts";
import type { SessionQueueRpcMethods } from "./capabilities/session-queue.ts";
import type { RestoreRpcMethods } from "./capabilities/restore.ts";
import type { DigestsRpcMethods } from "./capabilities/digests.ts";
import type { RequestMetadata } from "./request-metadata.ts";
import type { CatalogRpcMethods } from "./catalogs.ts";
import type { FormsRpcMethods } from "./forms.ts";
import type { SavedBranchesRpcMethods } from "./saved-branches.ts";
import type { ProjectEditRpcMethods } from "./project-edit.ts";
import type { ProviderRpcMethods } from "./providers.ts";
import type { TerminalRpcMethods } from "./terminals.ts";
import type { LocalFileRpcMethods } from "./local-files.ts";
import type { RagRpcMethods } from "./rag.ts";
import type { TargetsRpcMethods } from "./targets.ts";
import type { PluginsRpcMethods } from "./plugins.ts";
import type {
  HistoryAttachment,
  HistoryAttachmentRef,
} from "./capabilities/history.ts";
export interface ShellStopResult {
  state: "stopped" | "already-ended";
}
export type PeerMessageKind = "message" | "handoff";
export type PeerMessageDelivery = "queue" | "steer";
export interface PeerMessageSendParams {
  toSessionID: string;
  senderSessionID: string;
  text: string;
  kind?: PeerMessageKind;
  delivery?: PeerMessageDelivery;
  idempotencyKey?: string;
}
export interface PeerMessageSendResult {
  targetSessionID: string;
  messageID: string;
  state: import("./prompt-ledger.ts").LedgerState;
  deduplicated?: true;
}
export interface PeerMessageStatusParams {
  targetSessionID: string;
  messageID: string;
}
export type PeerMessageStatusResult = PeerMessageSendResult | null;
export const coreRequestMetadata: Readonly<Record<string, RequestMetadata>> = {
  "storage.reconcile": {
    kind: "read",
    pending: "Checking saved browser state",
    presentation: "feature-owned",
  },
  "session.get": { kind: "read", pending: "Loading conversation" },
  "session.children": { kind: "read", pending: "Loading sessions" },
  "sessions.list": { kind: "read", pending: "Loading sessions" },
  "sessions.identities": { kind: "read", pending: "Checking session" },
  // The transcript owns its read failures and their notices (plan decision 3).
  "session.messages": {
    kind: "read",
    pending: "Loading messages",
    presentation: "feature-owned",
  },
  "session.part": {
    kind: "read",
    pending: "Loading details",
    presentation: "feature-owned",
  },
  "sessions.acknowledgeMissing": {
    kind: "mutation",
    pending: "Dismissing notice",
    presentation: "bookkeeping",
  },
  "session.create": { kind: "mutation", pending: "Creating session" },
  "session.prompt": { kind: "mutation", pending: "Sending prompt" },
  "session.peer.send": {
    kind: "mutation",
    pending: "Sending peer message",
    presentation: "feature-owned",
    privatePayload: true,
  },
  "session.peer.status": {
    kind: "read",
    pending: "Checking peer message",
    presentation: "feature-owned",
  },
  "session.outbox.enqueue": {
    kind: "mutation",
    pending: "Sending prompt",
    presentation: "feature-owned",
    reloadCustody: "feature",
  },
  "session.outbox.recall": {
    kind: "mutation",
    pending: "Recalling prompt",
    presentation: "feature-owned",
  },
  "session.outbox.retry": {
    kind: "mutation",
    pending: "Sending prompt again",
    presentation: "feature-owned",
  },
  "session.outbox.input": { kind: "read", pending: "Loading queued input" },
  "session.outbox.status": {
    kind: "read",
    pending: "Checking prompt custody",
    presentation: "feature-owned",
  },
  "session.outbox.check": {
    kind: "read",
    pending: "Checking send",
    presentation: "feature-owned",
  },
  "session.outbox.consent": {
    kind: "mutation",
    pending: "Confirming Send anyway",
    presentation: "feature-owned",
  },
  "session.outbox.stopped": {
    kind: "read",
    pending: "Loading stopped prompts",
  },
  "session.shell": { kind: "mutation", pending: "Running command" },
  "shell.terminate": { kind: "mutation", pending: "Terminating shell" },
  "session.command": { kind: "mutation", pending: "Running command" },
  "session.abort": { kind: "mutation", pending: "Stopping session" },
  "session.withdraw": { kind: "mutation", pending: "Stopping" },
  "session.revert": { kind: "mutation", pending: "Rolling back" },
  "session.revertCode": { kind: "mutation", pending: "Reverting code changes" },
  "commands.list": { kind: "read", pending: "Loading commands" },
  "history.list": { kind: "read", pending: "Loading prompt history" },
  "history.prompt": {
    kind: "read",
    pending: "Saving an earlier prompt",
    presentation: "feature-owned",
  },
  "history.messages": {
    kind: "read",
    pending: "Reading conversation history",
    presentation: "feature-owned",
  },
  "savedBranches.list": {
    kind: "read",
    pending: "Listing saved branches",
    presentation: "feature-owned",
  },
  "savedBranches.summary": {
    kind: "read",
    pending: "Checking saved branch",
    presentation: "feature-owned",
  },
  "savedBranches.read": {
    kind: "read",
    pending: "Reading saved branch",
    presentation: "feature-owned",
  },
  "savedBranches.importStatus": {
    kind: "read",
    pending: "Checking saved branch import",
    presentation: "feature-owned",
  },
  "savedBranches.begin": {
    kind: "mutation",
    pending: "Preparing saved branch",
    presentation: "feature-owned",
  },
  "savedBranches.draftChunk": {
    kind: "mutation",
    pending: "Saving branch draft",
    presentation: "feature-owned",
  },
  "savedBranches.capture": {
    kind: "mutation",
    pending: "Saving earlier conversation",
    presentation: "feature-owned",
  },
  "savedBranches.delete": {
    kind: "mutation",
    pending: "Deleting saved branch",
    presentation: "feature-owned",
    choiceCustody: true,
  },
  "savedBranches.cancel": {
    kind: "mutation",
    pending: "Cancelling copy",
    presentation: "feature-owned",
  },
  "savedBranches.settle": {
    kind: "mutation",
    pending: "Updating saved branch",
    presentation: "feature-owned",
  },
  "savedBranches.importBegin": {
    kind: "mutation",
    pending: "Preparing saved branch import",
    presentation: "feature-owned",
  },
  "savedBranches.importChunk": {
    kind: "mutation",
    pending: "Importing saved branch",
    presentation: "feature-owned",
  },
  "savedBranches.importFinish": {
    kind: "mutation",
    pending: "Confirming saved branch import",
    presentation: "feature-owned",
  },
  "history.attachments": { kind: "read", pending: "Preparing attachments" },
  "images.list": { kind: "read", pending: "Finding images" },
  "find.files": { kind: "read", pending: "Finding files" },
  "agents.list": { kind: "read", pending: "Loading agents" },
  "resources.list": { kind: "read", pending: "Loading resources" },
  "frecency.list": { kind: "read", pending: "Loading recent files" },
  "frecency.bump": {
    kind: "mutation",
    pending: "Saving recent file",
    presentation: "bookkeeping",
  },
  "permission.list": { kind: "read", pending: "Loading permission requests" },
  "permission.reply": {
    kind: "mutation",
    pending: "Sending response",
    settles: "permission",
  },
  "question.list": { kind: "read", pending: "Loading questions" },
  "question.reply": {
    kind: "mutation",
    pending: "Sending answer",
    settles: "input",
  },
  "question.reject": {
    kind: "mutation",
    pending: "Skipping question",
    settles: "input",
  },
  "form.list": { kind: "read", pending: "Loading forms" },
  "form.reply": {
    kind: "mutation",
    pending: "Sending answers",
    settles: "input",
  },
  "form.cancel": {
    kind: "mutation",
    pending: "Cancelling form",
    settles: "input",
  },
  "prefs.get": { kind: "read", pending: "Loading settings" },
  "prefs.set": { kind: "mutation", pending: "Saving" },
};
export type PromptPart =
  & (
    | { kind: "text"; text: string }
    | {
      kind: "file";
      source: "upload";
      name: string;
      mime: string;
      dataBase64: string;
    }
    | {
      kind: "file";
      source: "path";
      path: string;
      label?: string;
      range?: { start: number; end?: number };
    }
    | { kind: "agent"; name: string }
    | {
      kind: "file";
      source: "resource";
      name: string;
      mime: string;
      uri: string;
      server: string;
      label?: string;
    }
    | {
      kind: "file";
      source: "history";
      name: string;
      mime: string;
      size: number;
      messageID: string;
      partID: string;
      sidecarID?: string;
    }
  )
  & { mention?: { start: number; end: number; text: string } };
export type PromptDelivery = "queue" | "steer";
export interface PromptInput {
  sessionID: string;
  /** Caller-captured native identity correlates pending and committed input. */
  messageID?: string;
  parts: PromptPart[];
  mode: "normal" | "shell";
  /** OTK drained a local send on idle; the native adapter rechecks that fence. */
  delivery?: PromptDelivery | "idle";
  agent?: string;
  model?: ModelRef;
  variant?: string;
  /** The selection fields the person changed on this draft. The other fields
   * are captured context: they keep the session's applied value (addendum 4).
   * Absent on older payloads, see `planSelection`. */
  selectionEdits?: readonly import("./selection-plan.ts").SelectionField[];
}
/** Native acceptance is not transcript admission or visible presentation. */
export interface PromptReceipt {
  messageID: string;
  state: "accepted" | "queued" | "started";
  /** Effective native delivery, after any native prompt hook. */
  delivery?: PromptDelivery;
  /** Exact native inbox entries ahead of this input, by kind. */
  ahead?: readonly import("./prompt-ledger.ts").AheadKind[];
}
/** A proven no-admission outcome: the port did not hand the input to native
 * because a named native condition holds. Returned, never thrown, so no
 * adapter wrapper can record it as a failure; core decides what it means
 * (addendum 4, D133). */
export interface PromptBlocked {
  state: "blocked";
  messageID: string;
  blocker: HandoffBlocker;
}
/** `native-busy`: native is running a reply and has no queue for this input.
 * `selection-needs-idle`: a real agent, model or variant change must wait
 * until native work and its inbox are clear. */
export type HandoffBlocker = "native-busy" | "selection-needs-idle";
/** Evidence for one exact session/message pair, never a send instruction. */
export type PromptEvidence =
  | { state: "present"; receipt: PromptReceipt }
  | { state: "absent" | "unsupported" | "unavailable" };
export interface WithdrawReceipt {
  state: "withdrawn" | "started" | "absent" | "unconfirmed";
}
/** Completion without a correlatable source identity is not silent success. */
export type SubmissionReceipt =
  | PromptReceipt
  | { state: "unconfirmed"; reason: string };
export interface FileMatch {
  path: string;
  directory: boolean;
}
export interface AgentOption {
  id?: string;
  name: string;
  description?: string;
  color?: AgentColor;
  model?: ModelRef;
  variant?: string;
}
export interface ResourceOption {
  name: string;
  description?: string;
  mime: string;
  uri: string;
  server: string;
}
export interface FrecencyEntry {
  path: string;
  score: number;
  last: number;
}
export interface PermissionReply {
  requestID: string;
  sessionID: string;
  optionId: string;
  message?: string;
}
export interface ShellInput {
  sessionID: string;
  messageID?: string;
  command: string;
  agent?: string;
  model?: ModelRef;
}
export interface CommandOption {
  /** Native skill identity is distinct from its displayed slash name. */
  skillID?: string;
  name: string;
  description?: string;
  aliases: string[];
  source: "server" | "mcp" | "skill" | "builtin" | "unknown";
  /** Adapter-owned binding to an OTK semantic action, never a surface name. */
  action?: string;
  /** Higher values win friendly-name collisions within this harness. */
  priority?: number;
  unavailable?: string;
  /** A native name-only skill route cannot select a skill behind this command. */
  skillConflict?: string;
}
export interface CommandInput {
  sessionID: string;
  messageID?: string;
  command: string;
  /** Explicit skill selection stays distinct from a same-named server command. */
  skill?: { id?: string; name: string };
  arguments: string;
  agent?: string;
  model?: ModelRef;
  variant?: string;
  /** As on `PromptInput`: the fields the person changed on this draft. */
  selectionEdits?: readonly import("./selection-plan.ts").SelectionField[];
  parts?: Extract<PromptPart, { kind: "file" }>[];
}
/** Wire contracts. Features extend this interface through module augmentation. */
export interface RpcMethods
  extends
    AdapterRpcMethods,
    InboxRpcMethods,
    LayoutRpcMethods,
    ModelsRpcMethods,
    UsageRpcMethods,
    StorageUsageRpcMethods,
    SourceRpcMethods,
    SessionActionsRpcMethods,
    SessionQueueRpcMethods,
    ProjectEditRpcMethods,
    ProviderRpcMethods,
    RestoreRpcMethods,
    DigestsRpcMethods,
    ApprovalRpcMethods,
    CatalogRpcMethods,
    TerminalRpcMethods,
    LocalFileRpcMethods,
    FormsRpcMethods,
    SavedBranchesRpcMethods,
    TargetsRpcMethods,
    PluginsRpcMethods,
    RagRpcMethods {
  "storage.reconcile": {
    params: { probes: import("./storage-reconciliation.ts").StorageProbe[] };
    result: import("./storage-reconciliation.ts").StorageReconcileState[];
  };
  "session.get": {
    params: { sessionID: string; purpose?: "send" };
    result: ContentSession & { load: import("./session-list.ts").LoadCoverage };
  };
  /** Store a notice dismissal on the Session Directory's missing verdict. */
  "sessions.acknowledgeMissing": {
    params: { sessionID: string; revision: string };
    result: boolean;
  };
  "sessions.list": {
    params: import("./session-list.ts").SessionListInput;
    result: import("./session-list.ts").SessionListPage;
  };
  "sessions.identities": {
    params: { ids: string[] };
    result: {
      id: string;
      directory: string;
      parentID?: string;
      hierarchy?: import("./session-hierarchy.ts").SessionHierarchyNode;
    }[];
  };
  "session.children": {
    params: { sessionID: string; before?: string };
    result: import("./session-list.ts").SessionListPage;
  };
  "session.messages": {
    params: import("./transcript.ts").MessagePageInput;
    result:
      & (
        | import("./transcript.ts").MessagePage
        | import("./transcript.ts").TranscriptSuperseded
      )
      & {
        load: import("./session-list.ts").LoadCoverage;
      };
  };
  "session.part": {
    params: {
      sessionID: string;
      messageID: string;
      partID: string;
    };
    result: {
      part: import("./content.ts").Part;
    };
  };
  "session.create": {
    params: {
      directory: string;
      title?: string;
      parentID?: string;
      instance?: string;
    };
    result: ContentSession;
  };
  "session.prompt": { params: PromptInput; result: PromptReceipt | null };
  "session.peer.send": {
    params: PeerMessageSendParams;
    result: PeerMessageSendResult;
  };
  "session.peer.status": {
    params: PeerMessageStatusParams;
    result: PeerMessageStatusResult;
  };
  "session.outbox.enqueue": {
    params: import("./prompt-outbox.ts").OutboxInput;
    result: import("./prompt-outbox.ts").OutboxWriteReceipt;
  };
  "session.outbox.recall": {
    params: import("./prompt-outbox.ts").OutboxID & { additional?: string[] };
    result: { recalled: boolean };
  };
  "session.outbox.retry": {
    params: import("./prompt-outbox.ts").OutboxID;
    result: { queued: boolean; messageID?: string };
  };
  "session.outbox.input": {
    params: import("./prompt-outbox.ts").OutboxID;
    result: import("./prompt-outbox.ts").OutboxInput | null;
  };
  "session.outbox.stopped": { params: { sessionID: string }; result: string[] };
  "session.outbox.status": {
    params: import("./prompt-outbox.ts").OutboxID;
    result: import("./prompt-outbox.ts").OutboxStatus | null;
  };
  "session.outbox.check": {
    params: import("./prompt-outbox.ts").OutboxID;
    result: PromptEvidence;
  };
  "session.outbox.consent": {
    params: import("./prompt-outbox.ts").OutboxID & { boundary: string };
    result: { queued: boolean };
  };
  "session.shell": { params: ShellInput; result: SubmissionReceipt };
  "shell.terminate": {
    params: { sessionID: string; shellID: string };
    result: ShellStopResult;
  };
  "session.command": {
    params: Omit<CommandInput, "arguments"> & { arguments?: string };
    result: SubmissionReceipt;
  };
  "commands.list": { params: { sessionID: string }; result: CommandOption[] };
  "history.list": { params: Record<string, never>; result: HistoryEntry[] };
  "history.prompt": {
    params: { sessionID: string; messageID: string };
    result: HistoryEntry | null;
  };
  "history.messages": {
    params: import("./transcript.ts").MessageSnapshotInput;
    result: import("./transcript.ts").MessagePage;
  };
  "history.attachments": {
    params: { refs: HistoryAttachmentRef[] };
    result: { items: HistoryAttachment[] };
  };
  "images.list": {
    params: {
      sessions: Pick<
        import("./task-images.ts").TaskImagePageInput,
        "id" | "before"
      >[];
    } & Omit<import("./task-images.ts").TaskImagePageInput, "id" | "before">;
    result: import("./task-images.ts").TaskImagePage[];
  };
  "find.files": {
    params: { sessionID: string; query?: string };
    result: FileMatch[];
  };
  "agents.list": {
    params: { sessionID: string; primary?: boolean };
    result: AgentOption[];
  };
  "resources.list": { params: { sessionID: string }; result: ResourceOption[] };
  "frecency.list": {
    params: { sessionID: string } | { directory: string };
    result: { directory: string; revision: number; entries: FrecencyEntry[] };
  };
  "frecency.bump": {
    params: { sessionID: string; path: string };
    result: null;
  };
  "session.abort": {
    params: {
      sessionID: string;
      recoverOutbox?: true;
      pendingMessageIDs?: string[];
    };
    result: null;
  };
  "session.withdraw": {
    params: { sessionID: string; messageID: string };
    result: WithdrawReceipt;
  };
  "session.revert": {
    params: { sessionID: string; messageID: string };
    result: ContentSession;
  };
  "session.revertCode": {
    params: { sessionID: string; messageID: string };
    result: ContentSession;
  };
  "permission.list": {
    params: { sessionID: string };
    result: PermissionRequest[];
  };
  "question.list": { params: { sessionID: string }; result: QuestionRequest[] };
  "question.reply": {
    params: { requestID: string; answers: string[][] };
    result: import("./pending-reply.ts").PendingReplyResult;
  };
  "question.reject": {
    params: { requestID: string };
    result: import("./pending-reply.ts").PendingReplyResult;
  };
  "permission.reply": {
    params: PermissionReply;
    result: import("./pending-reply.ts").PendingReplyResult;
  };
  "prefs.get": { params: Record<string, never>; result: Preferences };
  "prefs.set": {
    // Values are validated by the preference owner, including runtime choices.
    params: { key: keyof Preferences; value: unknown };
    result: Preferences;
  };
}
export type RpcMethod = keyof RpcMethods;
export type RpcParams<M extends RpcMethod> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethod> = RpcMethods[M]["result"];

export interface CreatedSessionReceipt {
  id: string;
  directory: string;
  title: string;
  projectID: string;
  timeCreated: number;
  timeUpdated: number;
  archived: boolean;
  parentID?: string;
}
export interface CoreRequestReceipts {
  "peer-message-sent": PeerMessageSendResult;
  "pending-reply-custody": import("./pending-reply.ts").PendingReplyCustody;
  "pending-reply-absent": import("./pending-reply.ts").ReplyResolvedAbsent;
  "form-replied": { completed: true };
  "form-cancelled": { completed: true };
  "session-created": CreatedSessionReceipt;
  "task-create-pending": import("./inbox.ts").TaskCreateCorrelation & {
    directory: string;
    name?: string;
    permissionAuto?: boolean;
    confirmed?: CreatedSessionReceipt;
  };
  "task-session-created": {
    task: import("./inbox.ts").TaskRecord;
    session: CreatedSessionReceipt;
    approval?: import("./approvals.ts").CreatedSessionApproval;
  };
  "session-rename-intent": { sessionID: string; title: string };
  "session-boundary-intent": {
    sessionID: string;
    messageID: string | null;
    mode?: "messages" | "code" | "restore";
    after?: number;
  };
  "session-boundary": {
    sessionID: string;
    messageID: string | null;
    mode?: "messages" | "code" | "restore";
    after?: number;
  };
  "prompt-sent": { completed: true; submission?: PromptReceipt };
  "prompt-outbox-enqueued": import("./prompt-outbox.ts").OutboxWriteReceipt;
  "prompt-outbox-recalled": { recalled: boolean };
  /** Send again admits a new intent linked to the original one. */
  "prompt-outbox-retried": { queued: boolean; messageID?: string };
  "prompt-selection": {
    sessionID: string;
    agent?: string;
    model?: ModelRef;
    variant?: string;
  };
  "shell-settled": { completed: true; submission?: SubmissionReceipt };
  "shell-terminated": { completed: true; state?: ShellStopResult["state"] };
  "command-settled": { completed: true; submission?: SubmissionReceipt };
  "interrupt-sent": { completed: true };
  "prompt-withdrawal": WithdrawReceipt;
  "permission-replied": { completed: true };
  "question-replied": { completed: true };
  "question-rejected": { completed: true };
}
