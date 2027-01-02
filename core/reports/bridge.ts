// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { fileLanguage, markdown } from "@otk/content";
import { historyEntry, omitUndefined } from "./capability-data.ts";
import type {
  ActivityFact,
  Call,
  DeliveryFact,
  LocationRequestsReport,
  MessageFact,
  NativeDirectoryFact,
  NativeProjectFact,
  NativeProjectListResult,
  PartFact,
  ProjectsReport,
  ReportAuthority,
  ReportPort,
  RequestFact,
  RequestsReport,
  RunStatusFact,
  SessionFact,
  SessionID,
  SessionsLiveInput,
  SessionsLiveOutcomesResult,
  SessionsReport,
  StatusReport,
  StreamID,
  ToolCallFact,
  ToolResultFact,
  ToolResultItemFact,
  TranscriptAppend,
  TranscriptPartKey,
  TranscriptReport,
  TranscriptSnapshot,
  WorkEvidenceFact,
} from "@otk/contract";
import type {
  HarnessSink,
  ProjectSeed,
  StreamingTextPart,
  TextPartIdentity,
  TranscriptIngress,
} from "@otk/harness";
import { HarnessError } from "@otk/harness";
import {
  isAssistantTerminal,
  isRealPrompt,
  knownHarnessState,
  latestTerminal,
  type OutcomeTime,
  outcomeTime,
  promptTextBlocks,
  reduceMessage,
} from "@otk/protocol";
import { RequestAttention } from "../features/request-attention.ts";
import { ReportedRevertBoundary } from "./revert-boundary.ts";
import { type RepairTarget, TranscriptRepair } from "./transcript-repair.ts";
import { type HelperLink, ReportedHelperProgress } from "./helper-progress.ts";
import {
  acquiredHelperLinks,
  attachPageHelpers,
  attachPartHelper,
  helperLinks,
  pageHelperLinks,
} from "./message-page.ts";
import {
  type MessagePage,
  type MessagePolicy,
  sessionErrorMessage,
} from "@otk/protocol";
import { formRequest } from "./hosted-forms.ts";
import type {
  Block,
  ContentOp,
  EvidenceInventory,
  FormRequest,
  HarnessProblem,
  HarnessState,
  HelperSummary,
  Message,
  Part,
  QuestionRequest,
  RunStatus,
  SessionMetadata,
  SupervisionEvidence,
  TaskImageRef,
  ToolCall,
  ToolResult,
  TranscriptVersion,
} from "@otk/protocol";

type Publication =
  & Pick<
    TranscriptIngress,
    | "checkpoint"
    | "publish"
    | "retain"
    | "replay"
    | "subscribed"
    | "open"
    | "observePart"
    | "replaceFullPoint"
    | "append"
    | "partEnded"
    | "replyOpened"
    | "replyEnded"
    | "sessionEnded"
    | "invalidate"
    | "release"
    | "resetClock"
    | "disconnect"
    | "discardText"
    | "observeOutput"
  >
  & Partial<Pick<TranscriptIngress, "part" | "overlay">>;
type Diagnostic = {
  report: string;
  error?: unknown;
  session?: SessionID;
  stream?: StreamID;
  dropped?: number;
  requestID?: string;
  message?: string;
};
export interface ReportBridgeOptions {
  sink: HarnessSink;
  legacyPackets?: boolean;
  publication: Publication;
  declaredMembers?(): readonly string[];
  now(): number;
  startGeneration(): number;
  diagnostic(value: Diagnostic): void;
  readSession?(id: SessionID, signal: AbortSignal): Promise<SessionFact>;
  refreshRequests?(ids: readonly SessionID[]): void;
  formsChanged?(): void;
  readQuestions?(id: SessionID, signal?: AbortSignal): Promise<void>;
  retainRemoval?(id: SessionID, metadata?: SessionMetadata): void;
  observeMetadata?(row: SessionMetadata, previous?: SessionMetadata): void;
  observeTranscript?(report: TranscriptReport, row?: SessionMetadata): void;
  observeAttention?(id: SessionID): void;
  observeProjectPopulation?(directory: string): void;
  readProjects?(signal: AbortSignal): Promise<NativeProjectListResult>;
  agentColor?(
    id: SessionID,
    agent: string,
  ): import("@otk/protocol").AgentColor | undefined;
  holdChild?(id: SessionID, held: boolean): void;
  readRepair?(
    session: SessionID,
    messageID: string,
    signal: AbortSignal,
  ): Promise<MessageFact | undefined>;
  recoveryPolicy?: Pick<
    MessagePolicy,
    "recoveryconcurrency" | "recoverypending"
  >;
  readOutcomes?(
    input: SessionsLiveInput,
    call: Call,
  ): Promise<SessionsLiveOutcomesResult>;
  onBootstrapped?(): void;
}

type Delivery = Pick<DeliveryFact, "message" | "state">;
declare const cutToken: unique symbol;
type RequestToken = { readonly [cutToken]: true };
interface RequestCut {
  readonly generation: number;
  readonly session: SessionID;
  readonly position: number;
  readonly kind?: RequestView;
}
export interface ReportBridge extends ReportPort {
  dispose(): void;
  /** Joins project seed installations and the publications ordered behind them. */
  projectsSettled(): Promise<void>;
  readonly capabilities: ReadonlySet<string>;
  markRequests(
    input: { session: SessionID; kind?: RequestView },
  ): { token: RequestToken };
  applyPulledRequests(
    input: { session: SessionID; items: RequestFact[]; token: RequestToken },
  ): void;
  deliveryFor(
    input: { session: SessionID; correlation: string },
  ): Delivery | undefined;
  requestViews(session?: string): RequestUpsert[];
  uncoveredRequestSessions(session: string, kind: RequestView): SessionID[];
  listQuestions(
    session: SessionID,
    signal?: AbortSignal,
  ): Promise<QuestionRequest[]>;
  requestsCovered(
    session: string,
    kind: "permission" | "question" | "form",
  ): boolean;
  formCut(): number;
  mergeLocationForms(
    items: FormRequest[],
    cut: number,
    directory?: string,
  ): FormRequest[];
  refreshQuestions(
    session: SessionID,
    signal?: AbortSignal,
  ): Promise<void> | undefined;
  mergeListed(items: readonly SessionMetadata[]): SessionMetadata[];
  ingestHydrated(fact: SessionFact): SessionMetadata | undefined;
  observeDurableRemoval(session: SessionID): void;
  hasTranscriptSnapshot(id: SessionID): boolean;
  capturePageEdits(id: SessionID, epoch: string): PageEdits;
  projectHeldPageMessage(id: SessionID, fact: MessageFact): Message;
  recovery(id: SessionID, retry?: boolean): MessagePage["recovering"];
  releaseViewer(id: SessionID): void;
  acquireViewer(id: SessionID): void;
  stopTranscript(): Promise<void>;
  observeSessionRevert(fact: SessionFact, held: boolean): SessionFact;
  observePageRevert(
    fact: SessionFact,
    held: boolean,
  ): TranscriptVersion | undefined;
  attachHelpers(page: MessagePage): void;
  messageQuestions(message: Message): MessageFact["questions"];
}

function workEvidence(fact: WorkEvidenceFact): EvidenceInventory {
  return {
    keys: fact.keys,
    fresh: fact.fresh,
    ...(fact.shellsComplete === undefined
      ? {}
      : { shellsComplete: fact.shellsComplete }),
    ...(fact.terminalShells === undefined
      ? {}
      : { terminalShells: fact.terminalShells }),
    ...(fact.items === undefined ? {} : {
      items: fact.items.flatMap(function knownItem(item) {
        const kind = item.kind === "execution"
          ? "execution" as const
          : item.kind === "shell"
          ? "shell" as const
          : undefined;
        return kind === undefined ? [] : [{ ...item, kind }];
      }),
    }),
  };
}

function withoutTerminal(
  value: SupervisionEvidence | undefined,
): SupervisionEvidence {
  const {
    terminal: _terminal,
    runID: _runID,
    outcome: _outcome,
    terminalOrigin: _origin,
    terminalObservedLive: _observed,
    legacyAcknowledgement: _acknowledgement,
    terminalFailure: _failure,
    ...rest
  } = value ?? {};
  return rest;
}

function activityEvidence(
  fact: ActivityFact,
  current?: SupervisionEvidence,
): SupervisionEvidence | undefined {
  const {
    work,
    inputs,
    permissions,
    completion,
    delivered,
    terminal,
    withdrawn,
  } = fact;
  if (
    !work && !inputs && !permissions && completion === undefined &&
    delivered === undefined && !terminal && !withdrawn?.length
  ) return current;
  const outcome = terminal?.outcome;
  const origin = terminal?.origin;
  const base = { ...(terminal ? withoutTerminal(current) : current) };
  const value = {
    ...base,
    ...(work ? { work: workEvidence(work) } : {}),
    ...(inputs ? { inputs: workEvidence(inputs) } : {}),
    ...(permissions ? { permissions: workEvidence(permissions) } : {}),
    ...(completion ? { completion } : {}),
    ...(delivered ? { delivered } : {}),
    ...(terminal
      ? latestTerminal(current, {
        terminal: terminal.terminal,
        runID: terminal.runID,
        outcome: outcome === "succeeded"
          ? "succeeded"
          : outcome === "failed"
          ? "failed"
          : outcome === "interrupted"
          ? "interrupted"
          : undefined,
        terminalOrigin: origin === "live"
          ? "live"
          : origin === "historical"
          ? "historical"
          : undefined,
        terminalObservedLive: terminal.observedLive,
        legacyAcknowledgement: terminal.acknowledgement,
        terminalFailure: omitUndefined(terminal.failure),
      })
      : {}),
  };
  if (withdrawn?.includes("completion")) delete value.completion;
  if (withdrawn?.includes("delivered")) delete value.delivered;
  return value;
}

function activityStatus(
  state: ActivityFact["state"] | undefined,
): SessionMetadata["status"] | undefined {
  if (state === "busy") return "busy";
  if (state === "retrying") return "retry";
  if (state === "idle" || state === "ended") return "idle";
}

function activityError(
  fact: ActivityFact | undefined,
  previous?: string,
): string | undefined {
  if (fact?.state === "busy") return undefined;
  if (fact?.state === "ended" && fact.outcome === "error") {
    return fact.cause ?? previous ?? "Execution failed.";
  }
  return previous;
}

/** Normalize only the legacy presentation; the opaque identity stays intact. */
export function sessionFactToMetadata(fact: SessionFact): SessionMetadata {
  const activity = fact.activity && activityEvidence(fact.activity);
  const error = fact.error ?? activityError(fact.activity);
  const errorState = fact.failure &&
    (fact.cleared?.includes("failure")
      ? { revision: fact.failure.revision, observations: [] }
      : omitUndefined(fact.failure));
  return {
    id: fact.id,
    parentID: fact.parentID,
    directory: fact.workspace?.kind === "directory"
      ? fact.workspace.path ?? ""
      : "",
    projectID: fact.nativeProject ?? "",
    ...(fact.creationKey === undefined
      ? {}
      : { taskCreateMarker: fact.creationKey }),
    // Legacy V2 metadata.ts:70,76,134-145.
    title: fact.title ?? "Untitled session",
    timeCreated: fact.created ?? 0,
    timeUpdated: fact.updated ?? 0,
    archived: fact.archived ?? false,
    checkoutRoot: fact.checkoutRoot,
    agent: fact.agent,
    status: activityStatus(fact.activity?.state) ?? "idle",
    activityAuthority: fact.activityAuthority === "current"
      ? "current"
      : fact.activityAuthority === "stale"
      ? "stale"
      : "unknown",
    retry: fact.retry,
    ...(activity ? { activity } : {}),
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
      ...(error === undefined ? {} : { error }),
      ...(errorState === undefined ? {} : { errorState }),
    },
  };
}

export type MetadataMergeMode = "report" | "scalar" | "hydrate";

export function mergeSessionMetadata(
  current: SessionMetadata | undefined,
  next: SessionMetadata,
  mode: MetadataMergeMode = "report",
): SessionMetadata {
  if (!current) return next;
  const newerScalar = current.timeUpdated > next.timeUpdated;
  const liveHydrate = mode === "hydrate" &&
    next.activityAuthority === "current";
  if (newerScalar && !liveHydrate) return current;
  const metadata = newerScalar ? current : next;
  const preserveCurrentActivity =
    (mode === "scalar" && next.activityAuthority === "unknown") ||
    (mode === "hydrate" && next.activityAuthority !== "current");
  const activity = preserveCurrentActivity ? current : next;
  return {
    ...metadata,
    status: activity.status,
    retry: activity.retry,
    activityAuthority: activity.activityAuthority,
    ...(current.activity || next.activity
      ? {
        activity: preserveCurrentActivity
          ? {
            ...withoutTerminal(current.activity),
            ...latestTerminal(current.activity, next.activity),
          }
          : {
            ...withoutTerminal(current.activity),
            ...withoutTerminal(next.activity),
            ...latestTerminal(current.activity, next.activity),
          },
      }
      : {}),
    attention: {
      ...activity.attention,
      permissions: current.attention.permissions,
      questions: current.attention.questions,
      childPermissions: current.attention.childPermissions,
      childQuestions: current.attention.childQuestions,
    },
  };
}

function metadataProjectionEqual(
  current: SessionMetadata,
  next: SessionMetadata,
): boolean {
  return current === next || (
    current.activityAuthority === next.activityAuthority &&
    JSON.stringify(current.attention) === JSON.stringify(next.attention) &&
    JSON.stringify(current.activity) === JSON.stringify(next.activity)
  );
}

/** Ordered publication behind project seed installation. Synchronous seeds
 * publish at once; an asynchronous installation delays this and every later
 * publication until it settles, so authority never precedes its seeds. */
export class SeedCut {
  #tail: Promise<void> | undefined;
  after(installed: void | Promise<void>, publish: () => void): void {
    const tail = this.#tail;
    if (!tail && !(installed instanceof Promise)) {
      publish();
      return;
    }
    const work: Promise<void> = Promise.all([tail, installed])
      .catch(function ignoreSeedFailure() {})
      .then(publish);
    this.#tail = work;
    work.catch(function reportedByPublisher() {}).finally(() => {
      if (this.#tail === work) this.#tail = undefined;
    });
  }
  async settled(): Promise<void> {
    while (this.#tail) await this.#tail.catch(() => {});
  }
}

/** A full fact reported while its text streams refreshes the buffered
 * identity (such as a reasoning `time.end`); the streamed text stays. */
export function refreshStreamingIdentity(
  buffered: TextPartIdentity,
  reported: TextPartIdentity,
): TextPartIdentity {
  return buffered.kind === reported.kind && buffered.id === reported.id
    ? reported
    : buffered;
}

/** Preserve the legacy message envelope and delegate all text rendering. */
export function messageFactToMessage(
  sessionID: SessionID,
  fact: MessageFact,
  projectPart = partFactToPart,
): Message {
  const { id, source, sourceOrder } = fact;
  const base = {
    id,
    source,
    sourceOrder,
    sessionID,
    time: { created: fact.time.created },
    parts: fact.parts.map(function convert(part) {
      return projectPart(part, fact.role, fact.time.created);
    }),
  };
  const model = fact.model?.model.trim()
    ? { model: fact.model.model, provider: fact.model.provider ?? "" }
    : undefined;
  const outcome = fact.outcomeTime === undefined
    ? {}
    : { outcomeTime: fact.outcomeTime };
  if (fact.role === "assistant") {
    const outcomeTime = fact.outcomeTime ?? reportedOutcomeTime(fact);
    // Legacy V2 classify.ts:359-360 uses unknown (null) cost and token counts.
    return {
      ...base,
      role: "assistant",
      agent: fact.agent ?? "",
      ...(model ? { model } : {}),
      time: {
        ...base.time,
        completed: fact.time.completed,
        lastOutput: fact.time.lastOutput ?? fact.time.created,
      },
      terminal: fact.terminal,
      replyTo: fact.replyTo,
      runStatus: runStatusFor(fact.runStatus, fact.runFailure),
      tokens: fact.tokens ??
        {
          input: null,
          output: null,
          reasoning: null,
          cache: { read: null, write: null },
        },
      cost: fact.cost ?? null,
      error: fact.error,
      interrupted: fact.interrupted ?? false,
      ...(outcomeTime && { outcomeTime }),
    };
  }
  if (fact.role === "user") {
    const origin = fact.origin as Extract<Message, { role: "user" }>["origin"];
    return {
      ...base,
      role: "user",
      agent: fact.agent,
      model,
      variant: fact.variant,
      origin,
      ...inboxDeliveryFor(fact.deliveryMode),
    };
  }
  const runStatus = runStatusFor(fact.runStatus, fact.runFailure);
  return {
    ...base,
    ...outcome,
    role: "context",
    ...(fact.replyTo === undefined ? {} : { replyTo: fact.replyTo }),
    ...inboxDeliveryFor(fact.deliveryMode),
    ...(fact.revert === undefined ? {} : { revert: fact.revert }),
    ...(runStatus === undefined ? {} : { runStatus }),
  };
}

export function inboxDeliveryFor(
  deliveryMode: MessageFact["deliveryMode"],
): { inbox: { delivery: "queue" | "steer" } } | Record<never, never> {
  return deliveryMode === "queue"
    ? { inbox: { delivery: "queue" } }
    : deliveryMode === "steer"
    ? { inbox: { delivery: "steer" } }
    : {};
}

/** The canonical outcome instant of a settled reported reply. It uses the
 * native completion, then the latest native output/part clock, never usage
 * timing; an unsettled reply has none. */
export function reportedOutcomeTime(
  fact: MessageFact,
): OutcomeTime | undefined {
  const state = fact.runStatus?.state;
  const settled = fact.terminal === true ||
    fact.time.completed !== undefined || !!fact.error ||
    fact.interrupted === true || state === "done" || state === "failed";
  if (!settled) return;
  return outcomeTime({
    completed: fact.time.completed,
    parts: [
      fact.time.lastOutput,
      ...fact.parts.map(function partClock(part) {
        const time = part.call?.time ?? part.time;
        return time?.end ?? time?.start;
      }),
    ],
  });
}

function runStatusFor(
  fact?: RunStatusFact,
  failure?: MessageFact["runFailure"],
): RunStatus | undefined {
  if (!fact) return;
  const { turnID, at, state, attempt, cause } = fact;
  if (state === "running") return { turnID, at, state: "running" };
  if (state === "done") return { turnID, at, state: "done" };
  if (state === "failed" && cause !== undefined) {
    return {
      turnID,
      at,
      state: "failed",
      cause,
      ...(failure ? { failure: omitUndefined(failure) } : {}),
    };
  }
  if (state === "retrying" && attempt !== undefined && cause !== undefined) {
    return { turnID, at, state: "retrying", attempt, cause };
  }
}

export function shouldShowToolFileUri(uri: string): boolean {
  return !uri.startsWith("data:");
}

export function toolImageInlineSrc(
  uri: string,
  picture?: TaskImageRef,
): string {
  return picture && uri.startsWith("data:") ? "" : uri;
}

/** The adapter supplies raw items; OTK owns their presentation. */
function toolResultItemBlocks(
  { kind, text, format, uri, name = "File", mime = "unknown", picture }:
    ToolResultItemFact,
): Block[] {
  if (kind === "text" && text !== undefined) {
    return format === "markdown" ? markdown(text) : [{ b: "code", text }];
  }
  if (kind !== "file" || uri === undefined) return [];
  const blocks: Block[] = [{
    b: "paragraph",
    inline: shouldShowToolFileUri(uri)
      ? [{ i: "text", text: `${name} (${mime}) ` }, { i: "code", text: uri }]
      : [{ i: "text", text: `${name} (${mime})` }],
  }];
  if (mime.startsWith("image/")) {
    blocks.push({
      b: "paragraph",
      inline: [{
        i: "image",
        src: toolImageInlineSrc(uri, picture),
        alt: name,
        ...(picture && { picture }),
      }],
    });
  }
  return blocks;
}

export function toolResultFor(fact?: ToolResultFact): ToolResult | undefined {
  if (!fact) return;
  const {
    kind,
    text,
    lang,
    startLine,
    endLine,
    totalLines,
    truncated,
    paths,
    offset,
    total,
    matches,
    directory,
  } = fact;
  if (kind === "blocks") {
    if (fact.items) {
      return {
        kind: "blocks",
        blocks: fact.items.flatMap(toolResultItemBlocks),
      };
    }
    if (text !== undefined) return { kind: "blocks", blocks: markdown(text) };
  }
  if (kind === "text" && text !== undefined) return { kind: "text", text };
  if (
    kind === "file" && text !== undefined && startLine !== undefined &&
    endLine !== undefined && truncated !== undefined
  ) {
    return {
      kind: "file",
      text,
      lang,
      startLine,
      endLine,
      totalLines,
      truncated,
    };
  }
  if (kind === "paths" && paths && truncated !== undefined) {
    return { kind: "paths", paths, offset, total, truncated };
  }
  if (kind === "matches" && matches && truncated !== undefined) {
    return { kind: "matches", matches, truncated };
  }
  if (
    kind === "skill" && text !== undefined && directory !== undefined && paths
  ) return { kind: "skill", text, directory, paths };
  if (text !== undefined) return { kind: "text", text };
}

function toolCallFor(fact: ToolCallFact): ToolCall {
  const { kind, ext: _ext, status, children, outputContent, ...fields } = fact;
  const base = {
    ...fields,
    children: children?.map(toolCallFor),
    outputContent: toolResultFor(outputContent),
    ...(kind === "write" && fields.lang === undefined && fields.path &&
      { lang: fileLanguage(fields.path) }),
  };
  const knownStatus: ToolCall["status"] = status === "running"
    ? "running"
    : status === "completed"
    ? "completed"
    : status === "error"
    ? "error"
    : status === "denied"
    ? "denied"
    : "pending";
  switch (kind) {
    case "bash":
    case "todo":
    case "question":
    case "read":
    case "search":
    case "fetch":
    case "websearch":
    case "skill":
    case "edit":
    case "write":
    case "patch":
    case "task":
      return { ...base, status: knownStatus, tool: kind } as ToolCall;
    default:
      return {
        ...base,
        tool: "external",
        status: knownStatus,
        name: fact.name ?? kind,
        summary: fact.summary ?? fact.title ?? kind,
      };
  }
}

/** Unknown kinds keep a generic labelled part, never pretend to be native text. */
export function partFactToPart(
  fact: PartFact,
  role = "assistant",
  now = 0,
): Part {
  const { id, source, kind, text = "" } = fact;
  const base = { id, ...(source === undefined ? {} : { source }) };
  switch (kind) {
    case "text":
      return {
        ...base,
        kind: "text",
        synthetic: fact.synthetic ?? false,
        blocks: role === "user" ? promptTextBlocks(text) : markdown(text),
      };
    case "reasoning":
      return {
        ...base,
        kind: "reasoning",
        ...(fact.title === undefined ? {} : { title: fact.title }),
        time: fact.time ?? { start: now },
        blocks: markdown(text),
      };
    case "meta":
      return { ...base, kind: "meta" };
    case "agent":
      if (fact.name !== undefined) {
        return { ...base, kind: "agent", name: fact.name };
      }
      break;
    case "file":
      if (fact.name !== undefined && fact.mime !== undefined) {
        const { name, mime, url, picture, path, range } = fact;
        return { ...base, kind: "file", name, mime, url, picture, path, range };
      }
      break;
    case "step":
      if (fact.phase === "start" || fact.phase === "finish") {
        return {
          ...base,
          kind: "step",
          phase: fact.phase === "finish" ? "finish" : "start",
          tokens: fact.tokens,
          cost: fact.cost,
        };
      }
      break;
    case "compaction":
      return {
        ...base,
        kind: "compaction",
        status: fact.status as Extract<Part, { kind: "compaction" }>["status"],
      };
    case "external": {
      const activity = fact.activity
        ? (() => {
          const { bodyLinks: _bodyLinks, ...rest } = fact.activity;
          return {
            ...rest,
            layout: activityLayout(fact.activity.layout),
            category: activityCategory(fact.activity.category),
            tone: fact.activity.tone === "error"
              ? "error" as const
              : "normal" as const,
            direction: fact.activity.direction === "outgoing"
              ? "outgoing" as const
              : undefined,
            work: fact.activity.work?.kind === "shell"
              ? { kind: "shell" as const }
              : undefined,
            completion: fact.activity.completion?.placement === "footer"
              ? { placement: "footer" as const }
              : undefined,
            body: activityBody(fact.activity),
          };
        })()
        : undefined;
      const part = omitUndefined<Extract<Part, { kind: "external" }>>({
        ...base,
        kind: "external",
        name: fact.name ?? kind,
        data: fact.data,
        content: fact.content,
        runAttempt: fact.runAttempt,
        failure: fact.publicFailure,
        activity,
      });
      // The existing compaction projection includes a detail slot in every state.
      if (part.activity?.category === "compaction") {
        part.activity.detail = fact.activity?.detail;
      }
      return part;
    }
    case "tool":
      if (fact.call) {
        return { ...base, kind: "tool", call: toolCallFor(fact.call) };
      }
      break;
  }
  return { ...base, kind: "unknown", label: fact.label ?? kind };
}

function activityBody(activity: NonNullable<PartFact["activity"]>) {
  if (activity.body === undefined && !activity.bodyLinks?.length) return;
  if (activity.work?.kind === "shell" && activity.body !== undefined) {
    return [{ b: "code" as const, text: activity.body }];
  }
  const blocks = markdown(activity.body ?? "");
  for (const { href, label } of activity.bodyLinks ?? []) {
    blocks.push({
      b: "paragraph",
      inline: [{ i: "link", href, inline: [{ i: "text", text: label }] }],
    });
  }
  return blocks;
}

function activityLayout(value: string): "boundary" | "row" {
  switch (value) {
    case "boundary":
      return "boundary";
    default:
      return "row";
  }
}

function activityCategory(
  value: string,
): import("@otk/protocol").DisclosureCategory {
  switch (value) {
    case "work":
    case "toolOutput":
    case "reasoning":
    case "fileChanges":
    case "system":
    case "delegation":
    case "outgoing":
    case "compaction":
    case "record":
    case "stepMarkers":
    case "snapshots":
    case "source":
      return value;
    default:
      return "record";
  }
}

type RequestUpsert = Extract<
  ContentOp,
  { op: "permission.upsert" | "question.upsert" | "form.upsert" }
>;
type RequestView = "permission" | "question" | "form";
const requestViews = ["permission", "question", "form"] as const;
type RequestRemoval = Extract<
  ContentOp,
  { op: "form.remove" | "permission.remove" | "question.remove" }
>;
/** The current request wire scopes by session and still uses native handles here. */
export function requestFactToOp(
  sessionID: SessionID,
  fact: RequestFact,
  now: number,
): RequestUpsert | undefined {
  const { id } = fact;
  switch (fact.kind) {
    case "permission": {
      const kind = fact.permissionKind ?? "generic";
      const title = fact.title ?? kind;
      return {
        op: "permission.upsert",
        request: {
          id,
          sessionID,
          kind,
          title,
          toolCall: fact.toolCall,
          // Legacy V2 pending.ts:527-546 uses the action, optional save list and observation time.
          patterns: fact.patterns ?? [],
          alwaysPatterns: fact.alwaysPatterns ?? [],
          options: fact.options ?? [],
          detail:
            (fact.detail ?? { kind: "generic", summary: title }) as Extract<
              RequestUpsert,
              { op: "permission.upsert" }
            >["request"]["detail"],
          time: fact.time ?? now,
        },
      };
    }
    case "question":
      return {
        op: "question.upsert",
        request: { id, sessionID, questions: fact.questions ?? [] },
      };
    case "form": {
      const request = formRequest(fact, sessionID);
      return request && { op: "form.upsert", request };
    }
  }
}

export function harnessStatusFor(
  report: StatusReport,
): {
  state?: HarnessState;
  problem?: HarnessProblem;
  error?: { code: string; message: string };
} {
  const { state, problem } = report;
  const known = state === undefined ? undefined : knownHarnessState(state);
  if (known === "unavailable") {
    return {
      state: known,
      problem: {
        code: problem?.code ??
          (state === known ? "unavailable" : "unknown-status"),
        text: problem?.text ?? "Not available here",
      },
    };
  }
  return {
    state: known,
    error: problem ? { code: problem.code, message: problem.text } : undefined,
  };
}

interface TrackedPart {
  identity: TextPartIdentity;
  text: string;
  open: boolean;
  repaired?: boolean;
  applied: Map<number, string>;
  settled?: StreamingTextPart;
}

function admitAppendOffset(
  part: TrackedPart,
  offset: number,
): "append" | "continue" | "restart" | undefined {
  if (part.open) {
    return offset === part.text.length ? "append" : undefined;
  }
  if (offset === part.text.length) return "continue";
  if (offset === 0 && !part.repaired) return "restart";
  return undefined;
}
type FinalParts = NonNullable<TranscriptReport["final"]>;
type FinalPart = FinalParts[number];
interface ReplyEnd {
  at?: number;
  started?: number;
  attempt?: number;
}
interface ReplyProgress {
  reply: string;
  start?: ActivityFact;
  end?: ReplyEnd;
  restarted?: boolean;
  pendingRestart?: boolean;
  body?: Extract<Message, { role: "assistant" }>;
}

/** The caller has an affirmative end for this same reply, even if clockless. */
function hasRestartEvidence(
  start: Pick<ActivityFact, "at" | "attempt">,
  end: ReplyEnd,
): boolean {
  if (start.attempt !== undefined || end.attempt !== undefined) {
    return start.attempt !== undefined && start.attempt > (end.attempt ?? -1);
  }
  const boundary = end.at ?? end.started;
  return start.at !== undefined && boundary !== undefined &&
    start.at > boundary;
}

interface Stream {
  generation: number;
  sessions: Set<SessionID>;
  life: AbortController;
}
interface Transcript {
  stream: StreamID;
  parts: Map<string, TrackedPart>;
  settling: Map<string, FinalPart | undefined>;
  invalid: boolean;
  unkeyedInvalid: boolean;
  blockedGaps: Set<string>;
  snapshot: boolean;
}
interface PageEdit {
  applied: boolean;
}
interface PageEditOwner {
  epoch: string;
  stream?: StreamID;
  controller: AbortController;
  pending: Map<string, PageEdit>;
}
interface PageEdits {
  readonly repaired: ReadonlySet<string>;
  join(
    items: readonly MessageFact[],
    reread: (signal: AbortSignal) => Promise<readonly MessageFact[]>,
    signal?: AbortSignal,
  ): Promise<void> | undefined;
  release(): void;
}
type RequestMark = { position: number; stream: StreamID };
interface RequestState {
  present: Map<string, RequestUpsert>;
  live: Map<string, RequestMark>;
  // Positive observations do not establish inventory coverage or absence.
  livePermissions: Map<string, Set<StreamID>>;
  stalePermissions: Set<string>;
  staleInputs: Set<string>;
  removed: Map<string, RequestMark>;
  coverage: Map<RequestView, { authority: ReportAuthority; stream?: StreamID }>;
  missingOptions: Set<string>;
}

function initialRequestCoverage(declared: boolean): ReportAuthority {
  // An unsupported kind is empty by construction, not awaiting inventory.
  return declared ? "unknown" : "current";
}

function requestViewKey(kind: string, id: string): string {
  return `${kind}.upsert:${id}`;
}

function retireLivePermission(
  state: RequestState,
  key: string,
  stream?: StreamID,
): void {
  const owners = state.livePermissions.get(key);
  if (stream !== undefined) owners?.delete(stream);
  if (stream === undefined || !owners?.size) state.livePermissions.delete(key);
}

function retireRequestStream(state: RequestState, stream: StreamID): boolean {
  let affected = false;
  for (const key of state.present.keys()) {
    if (state.live.get(key)?.stream === stream) {
      state.live.delete(key);
      affected = true;
    }
  }
  for (const [key, owners] of state.livePermissions) {
    if (!owners.has(stream)) continue;
    retireLivePermission(state, key, stream);
    affected = true;
  }
  for (const [kind, coverage] of state.coverage) {
    if (coverage.stream !== stream) continue;
    state.coverage.set(kind, { authority: "unknown" });
    if (coverage.authority !== "unknown") affected = true;
  }
  return affected;
}

/** Retire streamless (pulled) and dead-stream request coverage on disconnect. */
export function retireDetachedRequests(
  state: Pick<
    RequestState,
    "present" | "live" | "livePermissions" | "coverage"
  >,
  activeStreams: Pick<ReadonlySet<StreamID>, "has">,
): boolean {
  let affected = false;
  for (const key of state.present.keys()) {
    const mark = state.live.get(key);
    if (mark && !activeStreams.has(mark.stream)) {
      state.live.delete(key);
      affected = true;
    }
  }
  for (const [key, owners] of [...state.livePermissions.entries()]) {
    for (const owner of [...owners]) {
      if (activeStreams.has(owner)) continue;
      retireLivePermission(state as RequestState, key, owner);
      affected = true;
    }
  }
  for (const [kind, coverage] of state.coverage) {
    if (coverage.stream && activeStreams.has(coverage.stream)) continue;
    state.coverage.set(kind, { authority: "unknown" });
    if (coverage.authority !== "unknown") affected = true;
  }
  return affected;
}

type MessageOrder = Pick<Message, "id" | "time" | "sourceOrder">;
interface KnownMessage extends Omit<MessageOrder, "time"> {
  time?: MessageOrder["time"];
  role?: string;
  parts: Set<string>;
  revision?: string;
  revisions?: Map<string, string>;
}
type SnapshotRange = { kind: "complete" } | { kind: "empty" } | {
  kind: "tail";
  oldest: MessageOrder;
};

function snapshotOrder(a: MessageOrder, b: MessageOrder): number {
  const chronology = a.sourceOrder !== undefined && b.sourceOrder !== undefined
    ? a.sourceOrder - b.sourceOrder
    : a.time.created - b.time.created;
  return chronology || a.id.localeCompare(b.id);
}

/** Addendum 4: a tail starts at its oldest record, not at the start of history. */
export function snapshotRange(snapshot: TranscriptSnapshot): SnapshotRange {
  if (snapshot.complete) return { kind: "complete" };
  let oldest: MessageFact | undefined;
  for (const message of snapshot.messages) {
    if (!oldest || snapshotOrder(message, oldest) < 0) oldest = message;
  }
  return oldest ? { kind: "tail", oldest } : { kind: "empty" };
}

/** Only omit known facts that the snapshot proves absent. */
export function snapshotRemovals(
  known: ReadonlyMap<string, KnownMessage>,
  snapshot: TranscriptSnapshot,
): { messages: string[]; parts: TranscriptPartKey[] } {
  const covered = snapshotRange(snapshot);
  const included = new Map(snapshot.messages.map(function record(message) {
    return [message.id, message] as const;
  }));
  const messages: string[] = [], parts: TranscriptPartKey[] = [];
  for (const before of known.values()) {
    const next = included.get(before.id);
    if (next) {
      const ids = new Set(next.parts.map(function id(part) {
        return part.id;
      }));
      for (const part of before.parts) {
        if (!ids.has(part)) parts.push({ message: before.id, part });
      }
    } else if (
      covered.kind === "complete" ||
      (covered.kind === "tail" && before.time &&
        snapshotOrder({ ...before, time: before.time }, covered.oldest) >= 0)
    ) {
      messages.push(before.id);
    }
  }
  return { messages, parts };
}

/** A native reply point is settled once it is terminal. */
export function shouldRepairMissingMessage(input: {
  subscribed: boolean;
  deleted: boolean;
  suspended: boolean;
  streamCurrent: boolean;
  hasKnownBody: boolean;
  hasOpenRepair: boolean;
  hasRepairOwner: boolean;
}): boolean {
  return input.subscribed && !input.deleted && !input.suspended &&
    input.streamCurrent && !input.hasKnownBody && !input.hasOpenRepair &&
    input.hasRepairOwner;
}

export function settledReplyFact(fact: MessageFact): boolean {
  return fact.role === "assistant" &&
    (fact.terminal === true || fact.time.completed !== undefined);
}

/** Open parts whose reconnect checkpoint is a stale prefix of the retained
 * source. Native deltas are live-only, so a shorter checkpoint never
 * replaces source the stream already delivered. */
export function staleCheckpointParts(
  parts: ReadonlyMap<string, TrackedPart>,
  snapshot: TranscriptSnapshot,
): Map<string, TrackedPart> {
  const messages = new Map(snapshot.messages.map(function byID(message) {
    return [message.id, message] as const;
  }));
  const kept = new Map<string, TrackedPart>();
  for (const [id, part] of parts) {
    if (!part.open) continue;
    const [messageID, partID]: [string, string] = parseJson(id);
    const message = messages.get(messageID);
    if (!message) continue;
    const fact = message.parts.find(function samePart(value) {
      return value.id === partID;
    });
    if (!fact) continue;
    const checkpoint = fact.text ?? "";
    if (
      checkpoint.length < part.text.length && part.text.startsWith(checkpoint)
    ) kept.set(id, part);
  }
  return kept;
}

/** Choose the helper summary attached to an acquired page. A ready live
 * summary from reported child facts wins over an unavailable index summary. */
export function pageHelperSummary(
  indexed: HelperSummary | undefined,
  live: HelperSummary | undefined,
): HelperSummary | undefined {
  if (indexed?.state === "unavailable" && live?.state === "ready") return live;
  return indexed ?? live;
}

export function createReportBridge(
  {
    sink,
    legacyPackets,
    publication,
    declaredMembers,
    now,
    startGeneration,
    diagnostic,
    readSession,
    refreshRequests,
    formsChanged,
    readQuestions,
    retainRemoval,
    observeMetadata,
    observeTranscript,
    observeAttention,
    observeProjectPopulation,
    readProjects,
    readRepair,
    agentColor,
    recoveryPolicy,
    holdChild,
    readOutcomes,
    onBootstrapped,
  }: ReportBridgeOptions,
): ReportBridge {
  let generation: number | undefined;
  let serial = 0, dropped = 0, position = 0;
  const streams = new Map<StreamID, Stream>();
  const metadata = new Map<
    SessionID,
    { stream?: StreamID; value: SessionMetadata; live: boolean }
  >();
  const transcripts = new Map<SessionID, Transcript>();
  const pageEdits = new Map<SessionID, Set<PageEditOwner>>();
  const messageVersions = new Map<string, number>();
  function messageVersionKey(session: SessionID, id: string): string {
    return JSON.stringify([session, id]);
  }
  function bumpMessageVersion(session: SessionID, id: string): void {
    const k = messageVersionKey(session, id);
    messageVersions.set(k, (messageVersions.get(k) ?? 0) + 1);
  }
  const messages = new Map<SessionID, Map<string, KnownMessage>>();
  const questions = new WeakMap<
    Message,
    NonNullable<MessageFact["questions"]>
  >();
  const endedParts = new Map<SessionID, Set<string>>();
  const deleted = new Set<string>();
  const deletionCuts = new Map<SessionID, number>();
  const suspended = new Set<SessionID>();
  const replies = new Map<SessionID, ReplyProgress>();
  const helperActivityStreams = new Map<SessionID, StreamID>();
  const reverts = new ReportedRevertBoundary();
  const reportedReverts = new Map<
    SessionID,
    Pick<SessionFact, "revert" | "revertCommitted">
  >();
  const delivery = new Map<SessionID, Map<string, Delivery>>();
  const pending = new Map<SessionID, RequestState>();
  const projectsByID = new Map<string, NativeProjectFact>();
  const directories = new Map<string, NativeDirectoryFact>();
  let projectRead: Promise<void> | undefined;
  const projectSeedCut = new SeedCut();
  let projectReadAfter = 0, projectReadAttempts = 0;
  const routeReads = new Map<
    string,
    { task?: Promise<void>; after: number; attempts: number }
  >();
  let routes = new AbortController();
  const requestRoutes = new RequestAttention.Reported(
    sink.index,
    legacyPackets,
  );
  let requestSourceEpoch = 0;
  let stopRequestRoutes: (() => void) | undefined;
  const cuts = new WeakMap<RequestToken, RequestCut>();
  const capabilities = new Set<string>();
  let declaredCapabilities: readonly string[] = [];
  let requestFeeds: readonly string[] = [];
  let declaredRequestKinds = new Set<string>();
  const requestDeclarationCuts = new Map<string, number>();
  const heldChildren = new Set<SessionID>();
  const helpers = new ReportedHelperProgress({
    retain: function retain(id, held) {
      if (held) heldChildren.add(id);
      else heldChildren.delete(id);
      holdChild?.(id, held);
    },
    publish: function publish(link, summary) {
      publishTranscript(link.parent, {
        op: "task.progress",
        messageID: link.messageID,
        partID: link.partID,
        childSessionID: link.child,
        summary,
      });
    },
  });

  const repair = readRepair && recoveryPolicy
    ? new TranscriptRepair({
      policy: recoveryPolicy,
      wanted: function wanted(session) {
        return publication.subscribed(session) && !deleted.has(session);
      },
      read: function read({ session, messageID }, signal) {
        return readRepair(session, messageID, signal);
      },
      apply: function apply({ session }, fact, target) {
        return applyRepair(session, fact, target);
      },
      settled: settledReplyFact,
      publish: function publish(
        { session, messageID },
        partID,
        generation,
        state,
      ) {
        publishTranscript(session, {
          op: "stream.recovery",
          messageID,
          partID,
          generation,
          state,
        });
      },
      reconcile: function reconcile(session) {
        publishTranscript(session, { op: "stream.reconcile" });
      },
      failed: function failed(session, error) {
        log({ report: "transcript.repair", session, error });
      },
    })
    : undefined;
  const locationForms = new Map<
    string,
    Map<string, {
      stream: StreamID;
      position: number;
      request?: FormRequest;
    }>
  >();

  function log(value: Diagnostic): void {
    try {
      diagnostic(value);
    } catch { /* Diagnostics must not throw to the adapter. */ }
  }
  function synchronizeStart(): void {
    const next = startGeneration();
    if (next === generation) return;
    stopRequestRoutes?.();
    stopRequestRoutes = undefined;
    routes.abort();
    routes = new AbortController();
    routeReads.clear();
    projectsByID.clear();
    directories.clear();
    projectRead = undefined;
    projectReadAfter = projectReadAttempts = 0;
    generation = next;
    for (const stream of streams.values()) stream.life.abort();
    streams.clear();
    retirePageEdits();
    metadata.clear();
    transcripts.clear();
    messages.clear();
    endedParts.clear();
    deleted.clear();
    deletionCuts.clear();
    suspended.clear();
    replies.clear();
    helperActivityStreams.clear();
    reverts.release();
    reportedReverts.clear();
    repair?.release();
    heldChildren.clear();
    helpers.clear();
    delivery.clear();
    pending.clear();
    locationForms.clear();
    requestRoutes.clear();
    capabilities.clear();
    declaredCapabilities = [];
    requestFeeds = [];
    declaredRequestKinds = readDeclaredRequestKinds();
    requestDeclarationCuts.clear();
    position = 0;
  }
  function dispose(): void {
    stopRequestRoutes?.();
    stopRequestRoutes = undefined;
    routes.abort();
    for (const stream of streams.values()) stream.life.abort();
    streams.clear();
  }
  function accept(id: StreamID, report: string): Stream | undefined {
    synchronizeStart();
    const stream = streams.get(id);
    if (stream?.generation === generation) return stream;
    log({ report, stream: id, dropped: ++dropped });
  }
  function open(
    input: Parameters<ReportPort["open"]>[0],
  ): { stream: StreamID } {
    const stream = `s${++serial}`;
    try {
      synchronizeStart();
      if (input.instanceRestarted) requestSourceEpoch++;
      streams.set(stream, {
        generation: generation!,
        sessions: new Set(),
        life: new AbortController(),
      });
      stopRequestRoutes ??= sink.index?.observeTopology(replayRequestRoutes);
    } catch (error) {
      log({ report: "open", stream, error });
    }
    return { stream };
  }
  function retireDisconnected(
    options?: {
      stream?: StreamID;
      ownerSessions?: ReadonlySet<SessionID>;
    },
  ): SessionID[] {
    const stream = options?.stream;
    const ownerSessions = options?.ownerSessions;
    const retireDetached = !streams.size || !stream;
    const requestRefresh: SessionID[] = [];
    const run = () => {
      const staledIDs = new Set<SessionID>();
      // 1. Mark live closing/detached metadata rows inactive and notify
      // requestRoutes.streamClosed before staging or projecting.
      if (retireDetached) {
        for (const [id, entry] of metadata) {
          if (
            !entry.stream || entry.stream === stream ||
            !streams.has(entry.stream)
          ) {
            entry.stream = undefined;
            if (entry.live) {
              entry.live = false;
              requestRoutes.streamClosed(id);
              staledIDs.add(id);
            }
          }
        }
      } else if (stream && ownerSessions) {
        for (const id of ownerSessions) {
          const entry = metadata.get(id);
          if (entry?.stream === stream) {
            entry.stream = undefined;
            if (entry.live) {
              entry.live = false;
              requestRoutes.streamClosed(id);
              staledIDs.add(id);
            }
          }
        }
      }
      // 2. Retire pending request coverage and stage without emitting.
      // Track streamRetired separately from detachedRetired so requestRefresh
      // NEVER schedules HTTP pulls for streamless pulled sessions.
      const affectedIDs = new Set<SessionID>();
      const retiredPending = new Set<SessionID>();
      if (stream && ownerSessions) {
        for (const id of ownerSessions) {
          const request = pending.get(id);
          if (!request) continue;
          const streamRetired = retireRequestStream(request, stream);
          const detachedRetired = retireDetached
            ? retireDetachedRequests(request, streams)
            : false;
          if (streamRetired) requestRefresh.push(id);
          if (streamRetired || detachedRetired) {
            retiredPending.add(id);
            for (
              const affected of requestRoutes.stage(
                id,
                directRequestFacts(request),
              )
            ) affectedIDs.add(affected as SessionID);
          }
        }
      }
      if (retireDetached) {
        for (const [id, request] of pending) {
          if (retiredPending.has(id)) continue;
          if (retireDetachedRequests(request, streams)) {
            for (
              const affected of requestRoutes.stage(
                id,
                directRequestFacts(request),
              )
            ) affectedIDs.add(affected as SessionID);
          }
        }
      }
      // 3. Single pass over all affected rows: project final state in memory
      // and call sink.indexUpsert AT MOST ONCE (zero stale -> unknown bounce).
      const index = sink.index;
      for (const id of new Set([...staledIDs, ...affectedIDs])) {
        const current = index?.getMetadata(id);
        const tracked = metadata.get(id);
        const source = current ?? tracked?.value;
        if (!source) continue;
        const base: SessionMetadata = staledIDs.has(id)
          ? {
            ...source,
            activityAuthority: "stale",
            ...(source.activity?.work
              ? {
                activity: {
                  ...source.activity,
                  work: { keys: source.activity.work.keys, fresh: false },
                },
              }
              : {}),
          }
          : source;
        const final = index
          ? requestRoutes.project(base, { affected: affectedIDs.has(id) })
          : base;
        if (!current || !metadataProjectionEqual(current, final)) {
          sink.indexUpsert(final);
        }
        if (tracked) tracked.value = index?.getMetadata(id) ?? final;
      }
    };
    if (sink.index) sink.index.publicationPacket(run);
    else run();
    return requestRefresh;
  }
  function close({ stream }: Parameters<ReportPort["close"]>[0]): void {
    try {
      const owner = accept(stream, "close");
      if (!owner) return;
      owner.life.abort();
      streams.delete(stream);
      let refreshForms = false;
      for (const forms of locationForms.values()) {
        for (const [id, change] of forms) {
          if (change.stream !== stream) continue;
          forms.delete(id);
          refreshForms = true;
        }
      }
      if (refreshForms) formsChanged?.();
      if (!streams.size) {
        stopRequestRoutes?.();
        stopRequestRoutes = undefined;
      }
      const requestRefresh = retireDisconnected({
        stream,
        ownerSessions: owner.sessions,
      });
      for (const id of owner.sessions) {
        retirePageEdits(id, stream);
        const view = transcripts.get(id);
        if (view?.stream === stream) {
          publication.sessionEnded(id, "idle");
          suspendTranscript(id, view);
          delivery.delete(id);
        }
        if (helperActivityStreams.get(id) === stream) helpers.unavailable(id);
      }
      if (refreshRequests && requestRefresh.length) {
        // A synchronous native restart owns its replacement inventory. Do not
        // start reads from the closing evidence before that restart is visible.
        const source = requestSourceEpoch;
        queueMicrotask(function refreshRetiredRequests() {
          if (
            source !== requestSourceEpoch ||
            owner.generation !== startGeneration()
          ) return;
          try {
            refreshRequests(requestRefresh);
          } catch (error) {
            log({ report: "close", stream, error });
          }
        });
      }
    } catch (error) {
      log({ report: "close", stream, error });
    }
  }
  function statusState(
    input: StatusReport,
  ): ReturnType<typeof harnessStatusFor> {
    const result = harnessStatusFor(input);
    if (result.state) sink.connection(result.state, result.problem);
    return result;
  }
  function statusProblem(result: ReturnType<typeof harnessStatusFor>): void {
    if (result.error) sink.error?.(result.error);
  }
  function statusCapabilities(input: StatusReport): void {
    if (input.capabilities === undefined && input.requestFeeds === undefined) {
      return;
    }
    declaredCapabilities = input.capabilities ?? declaredCapabilities;
    requestFeeds = input.requestFeeds ?? requestFeeds;
    capabilities.clear();
    for (const value of [...declaredCapabilities, ...requestFeeds]) {
      capabilities.add(value.toLowerCase());
    }
    updateRequestDeclaration();
  }
  function status(input: StatusReport): void {
    try {
      synchronizeStart();
      if (input.state === "reconnecting" && transcripts.size) {
        publication.disconnect();
        for (const [id, view] of transcripts) suspendTranscript(id, view);
      }
      if (input.state === "reconnecting") {
        retireDisconnected();
        for (const id of helperActivityStreams.keys()) helpers.unavailable(id);
      }
      statusCapabilities(input);
      statusProblem(statusState(input));
      if (
        input.capabilities !== undefined || input.requestFeeds !== undefined
      ) {
        sink.capabilitiesChanged?.();
      }
    } catch (error) {
      log({ report: "status", error });
    }
  }
  function projectSessionFact(
    fact: SessionFact,
    current: SessionMetadata | undefined,
    mode: MetadataMergeMode = "report",
  ): SessionMetadata {
    const row = sessionFactToMetadata({
      ...fact,
      ...(current && {
        parentID: "parentID" in fact
          ? fact.parentID
          : current.parentID as SessionID | undefined,
        workspace: fact.workspace ??
          { kind: "directory", path: current.directory },
        nativeProject: fact.nativeProject ?? current.projectID,
        title: fact.title ?? current.title,
        created: fact.created ?? current.timeCreated,
        updated: fact.updated ?? current.timeUpdated,
        archived: fact.archived ?? current.archived,
      }),
      failure: fact.failure ?? current?.attention.errorState,
    });
    const merged = mergeSessionMetadata(current, row, mode);
    const preserveCurrentActivity = !!current && (
      (mode === "scalar" && row.activityAuthority === "unknown") ||
      (mode === "hydrate" && row.activityAuthority !== "current")
    );
    return fact.activity && merged !== current && merged.activity &&
        !preserveCurrentActivity
      ? {
        ...merged,
        activity: activityEvidence(fact.activity, merged.activity),
      }
      : merged;
  }
  function refreshSessionRequestProjection(value: SessionMetadata): void {
    requestRoutes.refresh(value.id, value.activityAuthority);
    if (!pending.has(value.id as SessionID)) {
      projectRequestAttention(
        value.id,
        requestState(value.id as SessionID),
        false,
      );
    }
  }
  function ingestHydrated(fact: SessionFact): SessionMetadata | undefined {
    synchronizeStart();
    if (deleted.has(fact.id)) return undefined;
    const index = sink.index;
    const previous = index
      ? index.getMetadata(fact.id)
      : metadata.get(fact.id)?.value;
    const value = projectSessionFact(fact, previous, "hydrate");
    const tracked = metadata.get(fact.id);
    const stream = tracked?.stream && streams.has(tracked.stream)
      ? tracked.stream
      : undefined;
    const live = Boolean(
      stream ||
        value.activityAuthority === "current" ||
        value.activity?.work?.fresh === true ||
        tracked?.live,
    );
    metadata.set(fact.id, { stream, value, live });
    const apply = () => {
      if (value !== previous) {
        sink.indexUpsert(value);
        refreshSessionRequestProjection(value);
      }
    };
    if (index) index.publicationPacket(apply);
    else apply();
    const settled = index?.getMetadata(fact.id) ?? value;
    metadata.set(fact.id, { stream, value: settled, live });
    if (value !== previous) {
      observeMetadata?.(settled, previous);
      if (previous && !previous.directory && settled.directory) {
        replayRequestRoutes(settled.id);
      }
    }
    return settled;
  }
  function sessionIndex(input: SessionsReport, stream: Stream): void {
    const upserts = new Map<SessionID, SessionMetadata>();
    for (const fact of input.upsert ?? []) {
      if (deleted.has(fact.id)) {
        if (!legacyPackets) continue;
        // The legacy producer fences its deleted identities until native admission.
        deleted.delete(fact.id);
      }
      const current = upserts.get(fact.id) ??
        (sink.index
          ? sink.index.getMetadata(fact.id)
          : metadata.get(fact.id)?.value);
      const value = projectSessionFact(fact, current, "report");
      stream.sessions.add(fact.id);
      metadata.set(fact.id, { stream: input.stream, value, live: true });
      upserts.set(fact.id, value);
    }
    for (const id of input.remove ?? []) {
      if (deleted.has(id)) continue;
      const previous = upserts.get(id) ?? sink.index?.getMetadata(id) ??
        metadata.get(id)?.value;
      upserts.delete(id);
      retireSessionRoutes(id);
      if (retainRemoval) retainRemoval(id, previous);
      else sink.indexRemove(id);
    }
    if (input.complete?.authority === "current") {
      const rows: SessionMetadata[] = [];
      const resetRows: SessionMetadata[] = [];
      for (const id of input.complete.ids) {
        if (deleted.has(id)) continue;
        const row = metadata.get(id)?.value;
        if (row) rows.push(row);
        const reported = upserts.get(id);
        if (reported) {
          requestRoutes.recordAuthority(id, reported.activityAuthority);
          resetRows.push(reported);
        }
        stream.sessions.add(id);
        upserts.delete(id);
      }
      sink.indexReset(rows);
      for (const value of resetRows) {
        refreshSessionRequestProjection(value);
      }
    }
    const rows = [...upserts.values()];
    const previous = rows.map(function prior(value) {
      return sink.index?.getMetadata(value.id);
    });
    const batch = legacyPackets && !!sink.index && rows.length > 1;
    if (batch) sink.indexReset(rows);
    for (const [position, value] of rows.entries()) {
      if (!batch) sink.indexUpsert(value);
      observeMetadata?.(value, previous[position]);
      refreshSessionRequestProjection(value);
      if (
        previous[position] && !previous[position]?.directory && value.directory
      ) {
        replayRequestRoutes(value.id);
      }
    }
  }
  function retireSessionRoutes(id: SessionID): void {
    for (const stream of streams.values()) stream.sessions.delete(id);
    metadata.delete(id);
    retireDeletedTranscript(id);
    pending.delete(id);
    requestRoutes.remove(id);
  }
  function observeDurableRemoval(id: SessionID): void {
    try {
      synchronizeStart();
      // The worker has already committed the tombstone in the index.
      if (!deleted.has(id)) retireSessionRoutes(id);
    } catch (error) {
      log({ report: "durable removal", error });
    }
  }
  function retireDeletedTranscript(id: SessionID): void {
    deleted.add(id);
    deletionCuts.set(id, ++position);
    routeReads.delete(id);
    retirePageEdits(id);
    publication.sessionEnded(id, "deleted");
    publication.release(id);
    publication.resetClock(id);
    transcripts.delete(id);
    messages.delete(id);
    endedParts.delete(id);
    delivery.delete(id);
    suspended.delete(id);
    replies.delete(id);
    helperActivityStreams.delete(id);
    repair?.release(id);
    reverts.release(id);
    reportedReverts.delete(id);
    helpers.releaseSession(id);
  }
  function mergeListed(items: readonly SessionMetadata[]): SessionMetadata[] {
    synchronizeStart();
    const index = sink.index;
    if (!index) {
      return items.filter(function live(row) {
        return !deleted.has(row.id);
      });
    }
    const rows: SessionMetadata[] = [];
    index.publicationPacket(function applyList() {
      for (const next of items) {
        if (deleted.has(next.id)) continue;
        const previous = index.getMetadata(next.id);
        const row = mergeSessionMetadata(previous, next, "scalar");
        if (row !== previous) {
          sink.indexUpsert(row);
          if (next.activityAuthority !== "unknown") {
            requestRoutes.refresh(row.id, row.activityAuthority);
          }
        }
        const accepted = index.getMetadata(next.id);
        if (accepted) rows.push(accepted);
      }
    });
    return rows;
  }
  function sessionActivity(
    input: ActivityFact[],
    stream: Stream,
    streamID: StreamID,
  ): void {
    for (const fact of input) {
      const { session, reply, state, outcome } = fact;
      if (deleted.has(session)) continue;
      stream.sessions.add(session);
      if (!observeReplyActivity(fact)) continue;
      helperActivityStreams.set(session, streamID);
      helpers.activity(fact);
      projectActivity(fact);
      observeAttention?.(session);
      if (state === "busy" && reply) publication.replyOpened(session, reply);
      if (state === "idle" || state === "ended") {
        if (
          state === "ended" && reply &&
          shouldRepairMissingMessage({
            subscribed: publication.subscribed(session),
            deleted: deleted.has(session),
            suspended: suspended.has(session),
            streamCurrent: streams.has(streamID),
            hasKnownBody: messages.get(session)?.get(reply)?.role !== undefined,
            hasOpenRepair: repair?.has(session, reply) === true,
            hasRepairOwner: !!repair,
          })
        ) {
          ensureTranscriptView(session, streamID);
          publication.replay.delivery.record({
            sessionID: session,
            operation: "transcript.repair",
            messageID: reply,
            state: "gap",
            reason: "missing-message-body",
          });
          repair!.requestMessage(session, reply);
        }
        repair?.terminal(session, state === "ended" ? reply : undefined);
        if (reply) publication.replyEnded(session, reply);
        if (state === "idle") publication.sessionEnded(session, "idle");
        else if (outcome === "idle") publication.sessionEnded(session, "idle");
        else if (outcome === "error") {
          if (!publication.subscribed(session)) {
            publication.sessionEnded(session, "error");
          }
          publishTranscript(session, {
            op: "session.error",
            error: fact.cause ?? "Execution failed.",
          });
        } else if (outcome === "aborted") {
          publication.sessionEnded(session, "aborted");
        }
      }
    }
  }
  function observeReplyActivity(fact: ActivityFact): boolean {
    const { session, reply, attempt, state } = fact;
    if (!reply) return true;
    const current = replies.get(session);
    const previous: ReplyProgress = current?.reply === reply
      ? current
      : { reply };
    const before = previous.end?.attempt ?? previous.start?.attempt;
    if (
      before !== undefined && (attempt ?? -1) < before &&
      (state === "busy" || state === "ended" || state === "idle")
    ) {
      return false;
    }
    if (state === "busy") {
      const restart = previous.end !== undefined;
      if (previous.end && !hasRestartEvidence(fact, previous.end)) return false;
      const at = previous.start?.at;
      if (
        !restart && at !== undefined && (attempt ?? -1) === (before ?? -1) &&
        (fact.at === undefined || fact.at < at)
      ) return false;
      // Numbered retries already publish at their activity edge. A clocked
      // start uses the arriving body, so there is only one start upsert.
      const immediate = restart && attempt !== undefined && previous.body;
      replies.set(session, {
        reply,
        start: fact,
        restarted: restart || previous.restarted,
        pendingRestart: restart ? !immediate : previous.pendingRestart,
        body: previous.body,
      });
      if (immediate) {
        publishTranscript(session, {
          op: "message.upsert",
          message: restartedReply(immediate, fact),
          restart: true,
        });
      }
    } else if (state === "ended") {
      const started = previous.start?.at ?? previous.body?.time.created;
      if (
        previous.restarted && started !== undefined && fact.at !== undefined &&
        fact.at < started && (attempt ?? -1) === (before ?? -1)
      ) return false;
      replies.set(session, {
        ...previous,
        pendingRestart: false,
        end: {
          started,
          at: fact.at ?? previous.end?.at,
          attempt: attempt ?? before,
        },
      });
    }
    return true;
  }
  function restartedReply(
    body: Extract<Message, { role: "assistant" }>,
    { at, attempt, cause }: ActivityFact,
  ) {
    const { completed: _completed, ...time } = body.time;
    const { outcomeTime: _outcomeTime, ...message } = body;
    return {
      ...message,
      parts: [],
      terminal: false,
      interrupted: false,
      time,
      error: undefined,
      runStatus: {
        turnID: body.replyTo ?? body.id,
        state: "running" as const,
        at: at ?? body.time.created,
        attempt,
        cause,
      },
    };
  }
  function currentRetryOverCompletion(
    session: SessionID,
    message: Message,
    attempt?: number,
  ): ActivityFact | undefined {
    const progress = replies.get(session);
    const start = progress?.start;
    if (
      !start || progress?.reply !== message.id || progress.end ||
      message.role !== "assistant" || !isAssistantTerminal(message)
    ) return;
    if (
      attempt === undefined && start.attempt !== undefined &&
      start.at !== undefined && message.time.completed !== undefined &&
      message.time.completed >= start.at
    ) return;
    if (
      hasRestartEvidence(
        {
          attempt: start.attempt,
          at: progress.restarted ? start.at : undefined,
        },
        { attempt, at: message.time.completed, started: message.time.created },
      )
    ) return start;
  }
  function rememberReplyBody(
    session: SessionID,
    message: Extract<Message, { role: "assistant" }>,
    attempt?: number,
  ): void {
    const current = replies.get(session);
    const previous = current?.reply === message.id ? current : undefined;
    // A page may also contain older replies. They do not replace the live
    // reply's evidence, nor a newer body already acquired from another page.
    if (
      !previous && current && (current.start ||
        (current.body && snapshotOrder(current.body, message) > 0))
    ) return;
    const end = isAssistantTerminal(message)
      ? {
        started: previous?.start?.at ?? previous?.end?.started ??
          message.time.created,
        at: previous?.end?.at ?? message.time.completed,
        attempt: previous?.end?.attempt ?? attempt ?? previous?.start?.attempt,
      }
      : previous?.end;
    replies.set(session, {
      ...previous,
      reply: message.id,
      body: message,
      end,
    });
  }
  function projectHeldPageMessage(
    session: SessionID,
    fact: MessageFact,
  ): Message {
    const message = messageFactToMessage(
      session,
      fact,
      function pagePart(part, role, now) {
        if (
          role === "assistant" && !fact.terminal &&
          fact.time.completed === undefined &&
          (part.kind === "text" || part.kind === "reasoning")
        ) {
          const owned = publication.part?.(session, fact.id, part.id);
          if (
            owned?.kind === part.kind && owned.stream?.mode === "appendable" &&
            !owned.stream.recovering
          ) return owned;
        }
        return partFactToPart(part, role, now);
      },
    );
    const retry = currentRetryOverCompletion(
      session,
      message,
      fact.runStatus?.attempt,
    );
    if (message.role !== "assistant") return message;
    if (!retry) {
      if (isAssistantTerminal(message) && !deleted.has(session)) {
        rememberReplyBody(session, message, fact.runStatus?.attempt);
      }
      return message;
    }
    // The restart may predate page capture. Apply the same restart projection
    // before overlaying the appendable text, which ignores terminal rows.
    return reduceMessage(message, {
      op: "message.upsert",
      message: restartedReply(message, retry),
      restart: true,
    })!;
  }
  function projectActivity(fact: ActivityFact): void {
    const indexed = metadata.get(fact.session);
    const row = sink.index
      ? sink.index.getMetadata(fact.session)
      : indexed?.value;
    if (!row || "deleted" in row && row.deleted) return;
    const activity = activityEvidence(fact, row.activity);
    const error = activityError(fact, row.attention.error);
    const status = activityStatus(fact.state) ?? row.status;
    if (
      activity === row.activity && error === row.attention.error &&
      status === row.status
    ) return;
    const { error: _previous, ...attention } = row.attention;
    const value = {
      ...row,
      status,
      ...(activity ? { activity } : {}),
      attention: { ...attention, ...(error === undefined ? {} : { error }) },
    };
    if (indexed) indexed.value = value;
    sink.indexUpsert(value);
    requestRoutes.reproject(value.id);
  }
  function reconcileCompleteActivity(
    input: SessionsReport,
    stream: Stream,
  ): void {
    if (input.activityComplete?.authority !== "current") return;
    const active = new Set(
      input.activity?.map(function session(fact) {
        return fact.session;
      }),
    );
    // The start sink is already scoped to the reporting instance.
    const rows = sink.index?.snapshotEntries() ??
      Array.from(metadata.values(), function row(record) {
        return record.value;
      });
    for (const entry of rows) {
      if (
        entry.status === "idle" || deleted.has(entry.id) ||
        active.has(entry.id as SessionID) ||
        ("deleted" in entry && entry.deleted)
      ) continue;
      const row = sink.index?.getMetadata(entry.id) ??
        metadata.get(entry.id as SessionID)?.value;
      if (!row) continue;
      const value: SessionMetadata = {
        ...row,
        status: "idle",
        retry: undefined,
        ...(row.activity?.work
          ? { activity: { ...row.activity, work: { keys: [], fresh: false } } }
          : {}),
      };
      stream.sessions.add(entry.id as SessionID);
      metadata.set(entry.id as SessionID, {
        stream: input.stream,
        value,
        live: true,
      });
      sink.indexUpsert(value);
    }
  }
  function restoreOutcomes(stream: Stream): void {
    if (!readOutcomes) return;
    const retained = sink.retainedSessions ?? [];
    const ids =
      (sink.retainedTerminalSessions
        ? sink.retainedTerminalSessions(retained)
        : retained) as readonly SessionID[];
    if (!ids.length) return;
    const requested = new Set(ids);
    const signal = stream.life.signal;
    const cut = position;
    void readOutcomes({ ids }, { signal }).then(function apply(result) {
      synchronizeStart();
      if (signal.aborted) return;
      for (const { id, terminal } of result.items) {
        if (!requested.has(id) || !terminal || retiredSince(id, cut)) continue;
        const row = sink.index?.getMetadata(id) ?? metadata.get(id)?.value;
        if (!row) continue;
        projectActivity({
          session: id,
          state: row.status === "retry" ? "retrying" : row.status,
          terminal,
        });
      }
    }).catch(function failed(error) {
      if (!signal.aborted) log({ report: "sessions.live.outcomes", error });
    });
  }
  function retiredSince(id: SessionID, cut: number): boolean {
    return deleted.has(id) || (deletionCuts.get(id) ?? 0) > cut;
  }
  function sessionBootstrap(
    bootstrapped: true | undefined,
    stream: Stream,
  ): void {
    if (!bootstrapped) return;
    restoreOutcomes(stream);
    if (onBootstrapped) onBootstrapped();
    else sink.bootstrapComplete();
  }
  function sessions(input: SessionsReport): void {
    try {
      const stream = accept(input.stream, "sessions");
      if (!stream) return;
      const publishSessions = function publishSessions() {
        // Only native streamed upserts may lift a deletion fence.
        const removals = input.remove && new Set(input.remove);
        for (const { id } of input.upsert ?? []) {
          // An upsert in a removal packet only supplies the tombstone's route.
          if (!removals?.has(id)) deleted.delete(id);
        }
        sessionIndex(input, stream);
        sessionActivity(input.activity ?? [], stream, input.stream);
        reconcileCompleteActivity(input, stream);
      };
      if (sink.index) sink.index.publicationPacket(publishSessions);
      else publishSessions();
      sessionBootstrap(input.bootstrapped, stream);
    } catch (error) {
      log({ report: "sessions", stream: input.stream, error });
    }
  }
  function key(message: string, part: string): string {
    return JSON.stringify([message, part]);
  }
  function publishTranscript(
    session: SessionID,
    event: Parameters<Publication["publish"]>[1],
    durable = true,
    fromSnapshot = false,
  ): void {
    if (publication.subscribed(session)) {
      publication.publish(session, event, durable);
      return;
    }
    if (durable) publication.retain(session, event);
    if (
      shouldRecordUnsubscribedReceipt({
        fromSnapshot,
        helperHeld: heldChildren.has(session),
      })
    ) {
      publication.replay.delivery.record({
        sessionID: session,
        operation: event.op,
        state: "unsubscribed",
        ...(event.op === "message.upsert"
          ? { messageID: event.message.id }
          : {}),
      });
    }
  }
  function isCompactionDelta(message: Message, existing: boolean): boolean {
    if (message.role !== "context" || message.parts.length !== 1) return false;
    const part = message.parts[0];
    return part.kind === "external" &&
      part.activity?.category === "compaction" &&
      part.activity.state?.facts.active === true &&
      (part.activity.body !== undefined || existing);
  }
  function track(
    session: SessionID,
    view: Transcript,
    message: string,
    fact: PartFact,
    projected: Part,
    mode: "live" | "full-point" | "terminal" = "live",
  ): Part {
    const id = key(message, fact.id);
    if (projected.kind !== "text" && projected.kind !== "reasoning") {
      view.parts.delete(id);
      return projected;
    }
    const { blocks: _blocks, ...identity } = projected;
    const ended = mode === "terminal" || endedParts.get(session)?.has(id);
    const previous = view.parts.get(id);
    if (ended && previous?.settled) return previous.settled;
    if (!ended && previous?.open && suspended.has(session)) {
      // An old append baseline cannot shadow a full replacement while held.
      publication.discardText(session, message, fact.id);
    }
    function checkpoint() {
      return { text: fact.text ?? "", source: identity.source };
    }
    // A repair owns the full raw point, not permission to reveal its tail.
    const projectedPart = mode === "full-point" && !ended
      ? publication.replaceFullPoint(
        session,
        message,
        identity,
        checkpoint(),
        false,
      )
      : publication.observePart(session, message, identity, checkpoint, ended);
    if (previous?.open && projectedPart.stream?.mode === "appendable") {
      previous.identity = refreshStreamingIdentity(previous.identity, identity);
      return projectedPart;
    }
    view.parts.set(id, {
      identity,
      text: fact.text ?? "",
      open: false,
      repaired: mode === "full-point" && !ended,
      applied: new Map(),
    });
    return projectedPart;
  }
  function ensureTrackedParts(
    session: SessionID,
    fact: MessageFact,
    view: Transcript,
  ): void {
    const message = messageFactToMessage(session, fact);
    if (message.role !== "assistant") return;
    const terminal = isAssistantTerminal(message);
    const mode = terminal ? "terminal" : "live";
    for (let i = 0; i < fact.parts.length; i++) {
      const part = message.parts[i];
      if (part.kind !== "text" && part.kind !== "reasoning") continue;
      const id = key(fact.id, fact.parts[i].id);
      if (view.parts.has(id)) continue;
      track(session, view, fact.id, fact.parts[i], part, mode);
    }
  }
  function knownMessages(session: SessionID): Map<string, KnownMessage> {
    let known = messages.get(session);
    if (!known) messages.set(session, known = new Map());
    return known;
  }
  function hasTranscriptSnapshot(session: SessionID): boolean {
    synchronizeStart();
    const view = transcripts.get(session);
    return view?.snapshot === true && !view.invalid;
  }
  function retirePageEdits(session?: SessionID, stream?: StreamID): void {
    for (const [id, owners] of pageEdits) {
      if (session !== undefined && id !== session) continue;
      for (const owner of owners) {
        if (stream !== undefined && owner.stream !== stream) continue;
        owners.delete(owner);
        owner.controller.abort();
      }
      if (!owners.size) pageEdits.delete(id);
    }
  }
  function capturePageEdits(session: SessionID, epoch: string): PageEdits {
    synchronizeStart();
    const owners = pageEdits.get(session) ?? new Set<PageEditOwner>();
    const stream = transcripts.get(session)?.stream;
    const controller = new AbortController();
    const owner: PageEditOwner = {
      epoch,
      stream: stream && streams.has(stream) ? stream : undefined,
      controller,
      pending: new Map(),
    };
    const repaired = new Set<string>();
    pageEdits.set(session, owners);
    owners.add(owner);
    function current() {
      synchronizeStart();
      return !controller.signal.aborted &&
        publication.replay.clock(session).epoch === epoch &&
        (owner.stream === undefined ||
          (streams.has(owner.stream) &&
            transcripts.get(session)?.stream === owner.stream));
    }
    return {
      repaired,
      join(items, reread, signal) {
        if (!current()) return;
        const batch = items.flatMap(function covered(item) {
          const edit = owner.pending.get(item.id);
          if (!edit) return [];
          if (!edit.applied) return [{ item, edit }];
          owner.pending.delete(item.id);
          repaired.add(item.id);
          return [];
        });
        if (!batch.length) return;
        const owned = signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal;
        return joinEdits();

        async function joinEdits() {
          // A legacy binding without a point reader can prove edits from a
          // fresh read of this same page, never by widening page coverage.
          let refreshed: readonly MessageFact[] | undefined;
          if (!readRepair) {
            try {
              refreshed = await reread(owned);
            } catch (error) {
              if (!current()) return;
              throw error;
            }
          }
          for (const { item, edit } of batch) {
            const id = item.id;
            if (!current() || owner.pending.get(id) !== edit) continue;
            if (!edit.applied) {
              const versionBefore = messageVersions.get(
                messageVersionKey(session, id),
              ) ?? 0;
              let fact: MessageFact | undefined;
              try {
                fact = readRepair
                  ? await readRepair(session, id, owned)
                  : refreshed?.find(function match(row) {
                    return row.id === id;
                  });
              } catch (error) {
                if (!current() || owner.pending.get(id) !== edit) continue;
                throw error;
              }
              signal?.throwIfAborted();
              if (!current() || owner.pending.get(id) !== edit) continue;
              const versionAfter = messageVersions.get(
                messageVersionKey(session, id),
              ) ?? 0;
              if (versionAfter !== versionBefore) {
                edit.applied = true;
              } else if (!edit.applied) {
                if (fact?.id === id) {
                  const view = transcripts.get(session)!;
                  edit.applied = publishMessage(
                    session,
                    fact,
                    view,
                    true,
                    false,
                    item,
                  );
                } else if (readRepair) {
                  throw new HarnessError(
                    "unavailable",
                    "Edited message unavailable",
                  );
                }
              }
            }
            if (edit.applied) repaired.add(id);
            if (owner.pending.get(id) === edit) owner.pending.delete(id);
          }
        }
      },
      release() {
        owners.delete(owner);
        if (!owners.size && pageEdits.get(session) === owners) {
          pageEdits.delete(session);
        }
        controller.abort();
      },
    };
  }
  function captureEdit(session: SessionID, stream: StreamID, id: string) {
    const owners = pageEdits.get(session);
    if (!owners?.size) return false;
    const edit: PageEdit = { applied: false };
    const epoch = publication.replay.clock(session).epoch;
    let captured = false;
    for (const owner of owners) {
      if (
        owner.epoch !== epoch ||
        (owner.stream !== undefined && owner.stream !== stream)
      ) continue;
      owner.stream = stream;
      owner.pending.set(id, edit);
      captured = true;
    }
    if (captured) {
      sink.heldRepair?.(session, { kind: "message", messageID: id });
      publication.replay.observeWitness(session, id);
    }
    return captured;
  }
  function suspendTranscript(session: SessionID, view: Transcript): void {
    if (suspended.has(session)) return;
    suspended.add(session);
    helpers.unavailable(session);
    repair?.release(session);
    for (const [id, part] of view.parts) {
      if (!part.open) continue;
      const [messageID, partID]: [string, string] = parseJson(id);
      publishTranscript(session, {
        op: "stream.recovery",
        messageID,
        partID,
        generation: 0,
        state: "recovering",
      });
    }
  }

  function resumeTranscript(
    session: SessionID,
    view: Transcript,
    snapshot?: TranscriptSnapshot,
  ): Map<string, TrackedPart> | undefined {
    if (!suspended.delete(session)) return;
    const kept = snapshot
      ? staleCheckpointParts(view.parts, snapshot)
      : new Map<string, TrackedPart>();
    for (const [id, part] of view.parts) {
      if (!part.open) continue;
      const [messageID, partID]: [string, string] = parseJson(id);
      publishTranscript(session, {
        op: "stream.recovery",
        messageID,
        partID,
        generation: 0,
        state: "ready",
      });
    }
    if (!kept.size) publication.release(session);
    else {
      for (const id of view.parts.keys()) {
        if (kept.has(id)) continue;
        const [messageID, partID]: [string, string] = parseJson(id);
        publication.discardText(session, messageID, partID);
      }
    }
    view.parts.clear();
    for (const [id, part] of kept) view.parts.set(id, part);
    // The snapshot starts a new native generation: retire the pre-outage
    // baseline so only a page or continuation from this cut settles Latest.
    // Retained source past a stale checkpoint continues in that generation.
    sink.invalidate(publication.invalidate(session));
    return kept;
  }

  function recovery(id: SessionID, retry = false): MessagePage["recovering"] {
    if (retry) repair?.retry(id);
    const result = repair?.snapshot(id) ?? [];
    if (!suspended.has(id)) return result;
    for (const [key, part] of transcripts.get(id)?.parts ?? []) {
      if (!part.open) continue;
      const [messageID, partID]: [string, string] = parseJson(key);
      result.push({ messageID, partID, generation: 0, state: "recovering" });
    }
    return result;
  }

  function releaseViewer(id: SessionID): void {
    synchronizeStart();
    repair?.release(id);
    helpers.links(id, []);
  }

  function acquireViewer(id: SessionID): void {
    synchronizeStart();
    if (!streams.size || !suspended.has(id)) return;
    for (const [key, part] of transcripts.get(id)?.parts ?? []) {
      if (!part.open) continue;
      const [messageID, partID]: [string, string] = parseJson(key);
      repair?.request(id, messageID, partID, true);
    }
  }

  function ensureTranscriptView(
    session: SessionID,
    streamID: StreamID,
  ): Transcript {
    let view = transcripts.get(session);
    if (!view) {
      view = {
        stream: streamID,
        parts: new Map(),
        settling: new Map(),
        invalid: false,
        unkeyedInvalid: false,
        blockedGaps: new Set(),
        snapshot: false,
      };
      transcripts.set(session, view);
    }
    return view;
  }

  async function stopTranscript(): Promise<void> {
    retirePageEdits();
    await repair?.stop();
    heldChildren.clear();
    helpers.clear();
  }

  function attachHelpers(page: MessagePage): void {
    const id = page.sessionID as SessionID;
    if (!deleted.has(id) && publication.subscribed(id)) {
      helpers.links(id, acquiredHelperLinks(page).filter(liveChild), "page");
    }
    const summaries: MessagePage["helpers"] = {};
    for (const { child } of pageHelperLinks(id, page.items)) {
      const summary = pageHelperSummary(
        sink.index?.helper(child),
        helpers.display(child),
      );
      if (summary) summaries[child] = summary;
    }
    attachPageHelpers(page, summaries);
  }

  function liveChild({ child }: { child: SessionID }): boolean {
    return !deleted.has(child);
  }

  function withLiveHelper(part: Part): Part {
    return attachPartHelper(part, function currentSummary(child) {
      return helpers.display(child);
    });
  }

  function messageQuestions(message: Message): MessageFact["questions"] {
    return questions.get(message);
  }

  function liveHelperLinks(
    parent: SessionID,
    messageID: string,
    parts: readonly Part[],
    partID?: string,
    order?: HelperLink["order"],
  ): void {
    if (!publication.subscribed(parent)) return;
    helpers.links(
      parent,
      helperLinks(parent, messageID, parts, order).filter(liveChild),
      {
        messageID,
        partID,
      },
    );
  }

  function resolveGap(view: Transcript, message: string, part?: string): void {
    if (part !== undefined) {
      if (!view.blockedGaps.delete(key(message, part))) return;
    } else {
      let removed = false;
      const prefix = `[${JSON.stringify(message)},`;
      for (const id of view.blockedGaps) {
        if (id.startsWith(prefix)) {
          view.blockedGaps.delete(id);
          removed = true;
        }
      }
      if (!removed) return;
    }
    if (!view.unkeyedInvalid && view.blockedGaps.size === 0) {
      view.invalid = false;
    }
  }

  function applyRepair(
    session: SessionID,
    fact: MessageFact,
    target?: RepairTarget,
  ): boolean | "pending" {
    const view = transcripts.get(session);
    const parts = target?.kind === "parts" ? target.parts : undefined;
    if (
      !view ||
      !streams.size ||
      (target?.kind === "parts"
        ? (!streams.has(view.stream) && !suspended.has(session))
        : (suspended.has(session) || !streams.has(view.stream))) ||
      deleted.has(session) ||
      !publication.subscribed(session)
    ) return false;
    if (
      !publishMessage(
        session,
        fact,
        view,
        true,
        false,
        undefined,
        parts,
        target?.kind === "message",
      )
    ) {
      return false;
    }
    if (
      parts && fact.role === "assistant" && !fact.terminal &&
      fact.time.completed === undefined
    ) {
      const covered = new Set(fact.parts.map(function identity(part) {
        return part.id;
      }));
      const missing: string[] = [];
      for (const id of parts) {
        if (covered.has(id)) view.blockedGaps.delete(key(fact.id, id));
        else missing.push(id);
      }
      if (missing.length) {
        for (const id of missing) view.blockedGaps.add(key(fact.id, id));
        return "pending";
      }
    }
    if (target?.kind === "message") {
      // Enforce bridge.ts's gap-resolution contract: a non-terminal empty-parts
      // header read cannot clear an existing blockedGaps entry on fact.id.
      if (settledReplyFact(fact) && fact.parts.length > 0) {
        resolveGap(view, fact.id);
      } else {
        for (const part of fact.parts) resolveGap(view, fact.id, part.id);
      }
      return true;
    }
    resolveGap(view, fact.id);
    if (target?.kind === "unkeyed" && view.blockedGaps.size === 0) {
      view.unkeyedInvalid = false;
      view.invalid = false;
    }
    return true;
  }
  function publishMessage(
    session: SessionID,
    fact: MessageFact,
    view: Transcript,
    repairing = false,
    fromSnapshot = false,
    replacing?: MessageFact,
    repairedParts?: ReadonlySet<string>,
    preserveLiveText = false,
  ): boolean {
    const known = knownMessages(session);
    if (
      !replacing && fact.revision !== undefined &&
      fact.revision === known.get(fact.id)?.revision
    ) {
      if (!repairing) ensureTrackedParts(session, fact, view);
      return false;
    }
    let message = messageFactToMessage(session, fact);
    if (message.role !== "context" && message.agent !== undefined) {
      const color = agentColor?.(session, message.agent);
      if (color !== undefined) message.agentColor = color;
    }
    const terminal = isAssistantTerminal(message);
    let restart = false;
    if (message.role === "assistant") {
      if (
        currentRetryOverCompletion(session, message, fact.runStatus?.attempt)
      ) {
        return false;
      }
      const progress = replies.get(session);
      if (progress?.reply === message.id && progress.pendingRestart) {
        progress.pendingRestart = false;
        restart = !terminal;
      }
      rememberReplyBody(session, message, fact.runStatus?.attempt);
    }
    if (replacing) {
      const previousParts = new Set(known.get(fact.id)?.parts);
      for (const { id } of replacing.parts) previousParts.add(id);
      for (const { id } of fact.parts) previousParts.add(id);
      for (const partID of previousParts) {
        const partKey = key(fact.id, partID);
        view.parts.delete(partKey);
        view.settling.delete(partKey);
        endedParts.get(session)?.delete(partKey);
        publication.discardText(session, fact.id, partID);
        if (!fact.parts.length) {
          // A bodyless upsert ordinarily means a header. Clear its old parts
          // explicitly so this exact empty replacement cannot retain them.
          publication.publish(session, {
            op: "part.remove",
            messageID: fact.id,
            partID,
          });
        }
      }
    }
    const mode = terminal
      ? "terminal"
      : repairing && !preserveLiveText
      ? "full-point"
      : "live";
    // A committed prompt is literal input, never an appendable output.
    for (let i = 0; message.role !== "user" && i < fact.parts.length; i++) {
      if (repairing && !preserveLiveText) {
        // The accepted point supersedes the append base that hit the gap.
        const partID = fact.parts[i].id;
        const id = key(fact.id, partID);
        if (!view.parts.get(id)?.settled) {
          publication.discardText(session, fact.id, partID);
          view.parts.delete(id);
        }
      }
      const part = message.parts[i];
      message.parts[i] = withLiveHelper(
        message.role === "assistant"
          ? track(session, view, fact.id, fact.parts[i], part, mode)
          : part,
      );
    }
    if (
      !replacing && message.role === "assistant" &&
      (preserveLiveText || known.get(fact.id)?.role === undefined)
    ) {
      const prefix = `[${JSON.stringify(fact.id)},`;
      if (!terminal) {
        let hasOpenText = false;
        for (const [partKey, tracked] of view.parts) {
          if (partKey.startsWith(prefix) && tracked.open) {
            hasOpenText = true;
            break;
          }
        }
        if (!fromSnapshot && hasOpenText) {
          // Flush lineBatch and align active.published === active.version before
          // overlay() snapshots active StreamBuffers parts (avoids stream-gap on
          // unterminated buffered deltas and avoids touching unrelated messages
          // when fact.id has no open parts).
          publication.checkpoint(session);
        }
        if (publication.overlay) {
          message = publication.overlay(message);
        }
      }
      const present = new Set(message.parts.map((part) => part.id));
      const restored: Part[] = [];
      for (const [partKey, tracked] of view.parts) {
        if (!partKey.startsWith(prefix) || !tracked.settled) continue;
        if (present.has(tracked.settled.id)) continue;
        present.add(tracked.settled.id);
        restored.push(withLiveHelper(tracked.settled));
      }
      if (restored.length) {
        message = {
          ...message,
          parts: [...message.parts, ...restored],
        };
      }
    }
    if (
      fact.time.firstOutput !== undefined || fact.time.lastOutput !== undefined
    ) {
      publication.observeOutput(
        session,
        fact.id,
        fact.time.firstOutput,
        fact.time.lastOutput,
      );
    }
    if (fact.questions) questions.set(message, fact.questions);
    if (
      isRealPrompt(message) &&
      fact.correlation !== undefined &&
      (fact.deliveryMode === undefined || message.inbox)
    ) {
      transcriptDelivered(session, [{
        correlation: fact.correlation,
        message: fact.id,
        state: message.inbox ? "queued" : "started",
      }]);
    }
    const upsert = {
      op: "message.upsert",
      message,
      ...(restart ? { restart: true } : {}),
    } as const;
    // An offscreen edit is normally retention-only, but this exact body was
    // acquired by a page and must be numbered into that page's capture.
    if (replacing) publication.publish(session, upsert);
    else {
      publishTranscript(
        session,
        upsert,
        fromSnapshot || !isCompactionDelta(message, known.has(message.id)),
        fromSnapshot,
      );
      if (repairedParts && message.role === "assistant") {
        for (const part of message.parts) {
          if (
            repairedParts.has(part.id) &&
            (part.kind === "text" || part.kind === "reasoning")
          ) {
            publishTranscript(session, {
              op: "part.upsert",
              messageID: message.id,
              part,
            });
          }
        }
      }
    }
    if (message.parts.length || replacing) {
      const { id, sourceOrder, time: { created } } = message;
      liveHelperLinks(session, id, message.parts, undefined, {
        id,
        sourceOrder,
        time: { created },
      });
    }
    helpers.message(session, fact);
    for (const part of message.parts) {
      settleTrackedPart(session, view, message.id, part.id);
    }
    if (!repairing) {
      repair?.supersedeMessage(session, fact.id);
    }
    if (terminal && !repairing) {
      if (fact.parts.length) {
        repair?.supersede(session, fact.id);
        resolveGap(view, fact.id);
      }
      repair?.terminal(session, fact.id);
    }
    const parts = replacing
      ? new Set<string>()
      : known.get(message.id)?.parts ?? new Set<string>();
    for (const part of message.parts) parts.add(part.id);
    known.set(message.id, {
      id: message.id,
      role: message.role,
      time: message.time,
      sourceOrder: message.sourceOrder,
      parts,
      revision: fact.revision,
      revisions: new Map(fact.parts.flatMap(function revision(part) {
        return part.revision === undefined ? [] : [[part.id, part.revision]];
      })),
    });
    return true;
  }
  function transcriptSnapshot(input: TranscriptReport, view: Transcript): void {
    if (!input.snapshot) return;
    resumeTranscript(input.session, view, input.snapshot);
    repair?.release(input.session);
    view.invalid = false;
    view.unkeyedInvalid = false;
    view.blockedGaps.clear();
    view.snapshot = true;
    const range = snapshotRange(input.snapshot);
    const included = new Map(input.snapshot.messages.map(function parts(fact) {
      const ids = fact.parts.map(function partID(part) {
        return part.id;
      });
      return [fact.id, new Set(ids)] as const;
    }));
    helpers.pruneLinks(input.session, function survives(link) {
      const parts = included.get(link.messageID);
      if (parts) return parts.has(link.partID);
      return range.kind !== "complete" &&
        (range.kind !== "tail" || !link.order ||
          snapshotOrder(link.order, range.oldest) < 0);
    });
    const removals = snapshotRemovals(
      messages.get(input.session) ?? new Map(),
      input.snapshot,
    );
    transcriptChanges(
      {
        ...input,
        snapshot: undefined,
        upsert: undefined,
        remove: removals,
      },
      view,
      true,
    );
    publication.checkpoint(input.session);
    for (const fact of input.snapshot.messages) {
      bumpMessageVersion(input.session, fact.id);
      publishMessage(input.session, fact, view, false, true);
    }
    helpers.confirm(input.session);
  }
  function transcriptChanges(
    input: TranscriptReport,
    view: Transcript,
    fromSnapshot = false,
  ): void {
    const finalParts = new Set(
      input.final?.map(function finalPart({ key: part }) {
        return key(part.message, part.part);
      }),
    );
    for (const fact of input.upsert?.messages ?? []) {
      bumpMessageVersion(input.session, fact.id);
      if (publishMessage(input.session, fact, view)) {
        const terminal = fact.role === "assistant" &&
          (fact.terminal === true || fact.time.completed !== undefined);
        if (!terminal) {
          for (const part of fact.parts) {
            repair?.supersede(input.session, fact.id, part.id);
            resolveGap(view, fact.id, part.id);
          }
          repair?.checkpoint(input.session, fact);
        }
      }
    }
    for (const { message, part } of input.upsert?.parts ?? []) {
      const previous = messages.get(input.session)?.get(message);
      if (
        part.revision !== undefined &&
        part.revision === previous?.revisions?.get(part.id)
      ) continue;
      bumpMessageVersion(input.session, message);
      const body = partFactToPart(part, previous?.role, now());
      const projected =
        previous?.role === "user" || previous?.role === "context"
          ? body
          : track(input.session, view, message, part, body);
      // The complete fact supplies identity to the final edge. Publish only
      // the canonical replacement when both are reported in one packet.
      if (!finalParts.has(key(message, part.id))) {
        publishTranscript(input.session, {
          op: "part.upsert",
          messageID: message,
          part: withLiveHelper(projected),
        });
      }
      liveHelperLinks(
        input.session,
        message,
        [projected],
        part.id,
        previous?.time && {
          id: message,
          sourceOrder: previous.sourceOrder,
          time: { created: previous.time.created },
        },
      );
      settleTrackedPart(input.session, view, message, part.id);
      repair?.supersede(input.session, message, part.id);
      resolveGap(view, message, part.id);
      helpers.part(input.session, message, part, part.id);
      const known = knownMessages(input.session);
      const owner = known.get(message) ??
        { id: message, parts: new Set<string>() };
      owner.parts.add(part.id);
      if (part.revision === undefined) owner.revisions?.delete(part.id);
      else (owner.revisions ??= new Map()).set(part.id, part.revision);
      known.set(message, owner);
    }
    for (const { message, part } of input.remove?.parts ?? []) {
      bumpMessageVersion(input.session, message);
      repair?.supersede(input.session, message, part);
      resolveGap(view, message, part);
      view.parts.delete(key(message, part));
      view.settling.delete(key(message, part));
      publishTranscript(
        input.session,
        {
          op: "part.remove",
          messageID: message,
          partID: part,
        },
        true,
        fromSnapshot,
      );
      messages.get(input.session)?.get(message)?.parts.delete(part);
      messages.get(input.session)?.get(message)?.revisions?.delete(part);
      helpers.part(input.session, message, undefined, part);
      liveHelperLinks(input.session, message, [], part);
    }
    for (const message of input.remove?.messages ?? []) {
      bumpMessageVersion(input.session, message);
      repair?.supersede(input.session, message);
      repair?.supersedeMessage(input.session, message);
      resolveGap(view, message);
      for (const id of view.parts.keys()) {
        if (id.startsWith(`[${JSON.stringify(message)},`)) {
          view.parts.delete(id);
        }
      }
      for (const id of view.settling.keys()) {
        if (id.startsWith(`[${JSON.stringify(message)},`)) {
          view.settling.delete(id);
        }
      }
      publishTranscript(
        input.session,
        {
          op: "message.remove",
          messageID: message,
        },
        true,
        fromSnapshot,
      );
      messages.get(input.session)?.delete(message);
      helpers.remove(input.session, message);
      liveHelperLinks(input.session, message, []);
    }
  }
  function transcriptInvalid(
    session: SessionID,
    invalid?: TranscriptReport["invalid"],
  ): void {
    retirePageEdits(session);
    if (invalid && invalid.kind === undefined && invalid.from === undefined) {
      // A view-wide invalidation can precede stream closure. Drain the old
      // source on its matching replay epoch before starting the new epoch.
      publication.sessionEnded(session, "idle");
    }
    if (invalid?.kind === "compaction") {
      sink.heldRepair?.(session, { kind: "compaction" });
    } else if (
      invalid?.kind === "tail" || (invalid && invalid.from === undefined)
    ) {
      if (invalid.kind === "tail" && invalid.from !== undefined) {
        reverts.staged(session, invalid.from);
      }
      sink.heldRepair?.(session, { kind: "revert", boundaryID: invalid.from });
    } else if (invalid?.from !== undefined) {
      sink.heldRepair?.(session, { kind: "message", messageID: invalid.from });
    }
    sink.invalidate(publication.invalidate(session));
  }
  function transcriptAppend(
    session: SessionID,
    view: Transcript,
    appends: TranscriptAppend[],
  ): void {
    for (const append of appends) {
      if (view.invalid || suspended.has(session)) return;
      // A recovering part waits for its terminal re-read; deltas never rearm it.
      if (repair?.owns(session, append.message, append.part)) continue;
      const partKey = key(append.message, append.part);
      const part = view.parts.get(partKey);
      if (part?.applied.get(append.offset) === append.text) continue;
      const admission = part && !endedParts.get(session)?.has(partKey)
        ? admitAppendOffset(part, append.offset)
        : undefined;
      if (part && admission) {
        if (admission !== "append") {
          const base = admission === "continue" ? part.text : "";
          const combined = base + append.text;
          const seed = publication.open(
            session,
            append.message,
            part.identity,
            combined,
          );
          part.text = base;
          publishTranscript(session, {
            op: "part.upsert",
            messageID: append.message,
            part: seed,
          });
        } else if (
          !publication.append(session, append.message, append.part, append.text)
        ) {
          view.invalid = true;
          view.unkeyedInvalid = true;
        }
        if (!view.invalid) {
          part.open = true;
          part.repaired = false;
          part.applied.set(append.offset, append.text);
          part.text += append.text;
          continue;
        }
      }
      // An unseeded delta is dropped, not opened over a checkpoint: the
      // viewer's repair point owns the part until its terminal re-read.
      if (repair && !view.invalid && publication.subscribed(session)) {
        repair.request(session, append.message, append.part);
        log({ report: "transcript.append", stream: view.stream, session });
        continue;
      }
      // No previous identity is an unknown transcript change (G4). Match
      // existing recovery rather than assuming a text/reasoning kind from an ID.
      view.invalid = true;
      view.blockedGaps.add(partKey);
      transcriptInvalid(session);
      repair?.request(session, append.message, append.part);
      log({ report: "transcript.append", stream: view.stream, session });
    }
  }
  function settleTrackedPart(
    session: SessionID,
    view: Transcript,
    message: string,
    part: string,
  ): void {
    const id = key(message, part);
    if (!view.settling.has(id)) return;
    const final = view.settling.get(id);
    transcriptEnded(session, view, [{ message, part }], final ? [final] : []);
  }
  function transcriptEnded(
    session: SessionID,
    view: Transcript,
    ended: TranscriptPartKey[],
    final: FinalParts = [],
  ): void {
    const finals = new Map(final.map(function finalKey(value) {
      return [key(value.key.message, value.key.part), value];
    }));
    const ends = new Map(ended.map(function endKey(value) {
      return [key(value.message, value.part), value];
    }));
    for (const [id, value] of finals) ends.set(id, value.key);
    for (const [id, { message, part }] of ends) {
      const canonical = finals.get(id);
      let tracked = view.parts.get(id);
      if (
        !tracked &&
        (canonical?.kind === "text" || canonical?.kind === "reasoning")
      ) {
        const identity = canonical.kind === "text"
          ? { kind: "text" as const, id: part, synthetic: false }
          : { kind: "reasoning" as const, id: part, time: { start: now() } };
        tracked = {
          identity,
          text: canonical.text,
          open: false,
          applied: new Map(),
        };
        view.parts.set(id, tracked);
      }
      if (!tracked) {
        view.settling.set(id, canonical);
        continue;
      }
      tracked.text = canonical?.text ?? tracked.text;
      const finished = publication.partEnded(
        session,
        message,
        tracked.identity,
        tracked.text,
      );
      tracked.settled = finished;
      let retired = endedParts.get(session);
      if (!retired) endedParts.set(session, retired = new Set());
      retired.add(id);
      publishTranscript(session, {
        op: "part.upsert",
        messageID: message,
        part: finished,
      });
      if (canonical) {
        repair?.supersede(session, message, part);
        resolveGap(view, message, part);
      }
      view.settling.delete(id);
      tracked.open = false;
    }
  }
  function transcriptState(
    input: TranscriptReport,
    cutAlreadyInvalidated: boolean,
  ): void {
    const { state, session } = input;
    if (!state) return;
    const { selection, revert, todos, diff, failure } = state;
    if (failure) {
      publication.publish(session, {
        op: "session.error",
        errorState: omitUndefined(failure),
        error: sessionErrorMessage(failure),
      });
    }
    if (selection) {
      const { agent, model, variant } = selection;
      publication.publish(session, {
        op: "session.selection",
        selection: {
          agent,
          model: model && { ...model, provider: model.provider ?? "" },
          variant,
        },
      });
    }
    const cleared = state.cleared?.includes("revert");
    if (revert || cleared) {
      const next = cleared ? undefined : revert;
      const previous = reportedReverts.get(session);
      // The stream is authoritative for held reads even if an earlier pull
      // already accounted for this boundary's invalidation.
      reportedReverts.set(session, {
        ...previous,
        revert: next,
      });
      const invalidate = reverts.observe(session, next, "stream", true);
      if (invalidate && !cutAlreadyInvalidated) {
        sink.invalidate(publication.invalidate(session));
      }
      if (
        invalidate || (publication.subscribed(session) &&
          JSON.stringify(previous?.revert) !== JSON.stringify(next))
      ) {
        publication.publish(
          session,
          {
            op: "session.revert",
            ...(next?.boundaryID === undefined
              ? {}
              : { boundaryID: next.boundaryID }),
            messageIDs: next?.messageIDs ?? [],
            files: next?.files ?? [],
            ...(next?.prompt ? { prompt: historyEntry(next.prompt) } : {}),
          },
        );
      }
    }
    if (state.revertCommitted) {
      reportedReverts.set(session, {
        ...reportedReverts.get(session),
        revertCommitted: state.revertCommitted,
      });
      publishTranscript(session, {
        op: "session.revert.committed",
        ...state.revertCommitted,
      });
    }
    if (todos) {
      publication.publish(session, {
        op: "todo.set",
        items: todos as Extract<ContentOp, { op: "todo.set" }>["items"],
      });
    }
    if (diff) {
      publication.publish(session, {
        op: "diff.set",
        files: diff as Extract<ContentOp, { op: "diff.set" }>["files"],
      });
    }
  }
  function observeSessionRevert(fact: SessionFact, held: boolean): SessionFact {
    if (held) {
      return {
        ...fact,
        revert: undefined,
        revertCommitted: undefined,
        ...reportedReverts.get(fact.id),
      };
    }
    observePageRevert(fact, false);
    return fact;
  }
  function observePageRevert(fact: SessionFact, held: boolean) {
    if (!reverts.observe(fact.id, fact.revert, "pull", held)) return;
    const invalidation = publication.invalidate(fact.id);
    sink.invalidate(invalidation);
    return invalidation.version;
  }
  function transcriptDelivered(
    session: SessionID,
    facts: DeliveryFact[],
  ): void {
    if (!facts.length) return;
    const values = delivery.get(session) ?? new Map<string, Delivery>();
    delivery.set(session, values);
    for (const { correlation, message, state } of facts) {
      values.delete(correlation);
      values.set(correlation, { message, state });
      if (values.size > 256) values.delete(values.keys().next().value!);
    }
  }
  function deliveryFor(
    { session, correlation }: Parameters<ReportBridge["deliveryFor"]>[0],
  ): Delivery | undefined {
    try {
      synchronizeStart();
      const value = delivery.get(session)?.get(correlation);
      return value && { ...value };
    } catch (error) {
      log({ report: "deliveryFor", session, error });
    }
  }
  function transcript(input: TranscriptReport): void {
    try {
      const stream = accept(input.stream, "transcript");
      const { session } = input;
      if (!stream || deleted.has(session)) return;
      observeTranscript?.(
        input,
        sink.index?.getMetadata(session) ?? metadata.get(session)?.value,
      );
      stream.sessions.add(session);
      let view = transcripts.get(session);
      const replace = view !== undefined && view.stream !== input.stream;
      if (replace && !input.snapshot && !suspended.has(session)) return;
      for (const message of input.changed ?? []) {
        publication.replay.observeWitness(session, message);
      }
      if (view && replace && input.snapshot) {
        retirePageEdits(session, view.stream);
      }
      const kept = view && replace && input.snapshot
        ? resumeTranscript(session, view, input.snapshot)
        : undefined;
      // Full facts don't depend on the old offset baseline. They may arrive
      // during suspension, but only a snapshot transfers append authority.
      if (!view || (replace && input.snapshot)) {
        delivery.delete(session);
        view = {
          stream: input.stream,
          parts: new Map(kept),
          settling: new Map(),
          invalid: false,
          unkeyedInvalid: false,
          blockedGaps: new Set(),
          snapshot: false,
        };
        transcripts.set(session, view);
      }
      const currentView = view;
      helpers.batch(session, function projectFacts() {
        transcriptSnapshot(input, currentView);
        transcriptChanges(input, currentView);
      });
      transcriptAppend(session, view, input.append ?? []);
      transcriptEnded(session, view, input.ended ?? [], input.final);
      for (const reply of input.endedReplies ?? []) {
        publication.replyEnded(session, reply);
      }
      const missingBodyLogged = new Set<string>();
      for (const { message, part } of input.repair ?? []) {
        if (part === "") {
          if (
            shouldRepairMissingMessage({
              subscribed: publication.subscribed(session),
              deleted: deleted.has(session),
              suspended: suspended.has(session),
              streamCurrent: streams.has(input.stream),
              hasKnownBody: messages.get(session)?.get(message)?.role !==
                undefined,
              hasOpenRepair: repair?.has(session, message) === true,
              hasRepairOwner: !!repair,
            })
          ) {
            if (!missingBodyLogged.has(message)) {
              missingBodyLogged.add(message);
              publication.replay.delivery.record({
                sessionID: session,
                operation: "transcript.repair",
                messageID: message,
                state: "gap",
                reason: "missing-message-body",
              });
            }
            repair!.requestMessage(session, message);
          }
          continue;
        }
        repair?.requestReported(session, message, part);
      }
      for (const { message, lastOutput } of input.clocks ?? []) {
        if (!Number.isFinite(lastOutput)) continue;
        publishTranscript(session, {
          op: "message.clock",
          messageID: message,
          lastOutput,
        });
      }
      if (input.metadataIncomplete) {
        publishTranscript(session, { op: "stream.reconcile" });
      }
      // A staged tail also trims held rows. Cut once before publishing the
      // matching state so its event uses the post-invalidation clock.
      const stagedTail = input.invalid?.kind === "tail" &&
        input.invalid.from !== undefined &&
        input.invalid.from === input.state?.revert?.boundaryID &&
        !input.state?.cleared?.includes("revert");
      if (stagedTail) {
        view.invalid = true;
        view.unkeyedInvalid = true;
        transcriptInvalid(session, input.invalid);
      }
      transcriptState(input, stagedTail);
      if (
        input.invalid && !stagedTail &&
        !(input.invalid.kind === "edit" && input.invalid.from !== undefined &&
          captureEdit(session, input.stream, input.invalid.from))
      ) {
        view.invalid = true;
        view.unkeyedInvalid = true;
        transcriptInvalid(session, input.invalid);
      }
      transcriptDelivered(session, input.delivered ?? []);
    } catch (error) {
      log({
        report: "transcript",
        stream: input.stream,
        session: input.session,
        error,
      });
    }
  }
  function requestState(session: SessionID): RequestState {
    const state = pending.get(session) ??
      {
        present: new Map(),
        live: new Map(),
        livePermissions: new Map(),
        stalePermissions: new Set<string>(),
        staleInputs: new Set<string>(),
        removed: new Map(),
        coverage: new Map(),
        missingOptions: new Set<string>(),
      };
    pending.set(session, state);
    return state;
  }

  function readDeclaredRequestKinds(): Set<string> {
    const members = declaredMembers?.() ?? [];
    return new Set(requestViews.filter(function declared(kind) {
      const group = `${kind}s`;
      if (capabilities.has(`${group}.feed`)) return true;
      return members.some(function belongsToKind(member) {
        return member.startsWith(`${group}.`);
      });
    }));
  }

  function updateRequestDeclaration(): void {
    const next = readDeclaredRequestKinds();
    const changed = requestViews.filter(function changedKind(kind) {
      return next.has(kind) !== declaredRequestKinds.has(kind);
    });
    if (!changed.length) return;
    declaredRequestKinds = next;
    const cut = ++position;
    for (const kind of changed) requestDeclarationCuts.set(kind, cut);
    for (const [session, state] of pending) {
      for (const kind of changed) {
        state.coverage.delete(kind);
        if (next.has(kind)) continue;
        const prefix = `${kind}.upsert:`;
        for (const key of state.live.keys()) {
          if (key.startsWith(prefix)) state.live.delete(key);
        }
        for (const key of state.present.keys()) {
          if (key.startsWith(prefix)) removeRequest(session, state, key);
        }
      }
      projectRequestAttention(session, state);
    }
  }

  function requestIsCurrent(state: RequestState, kind: RequestView): boolean {
    return (state.coverage.get(kind)?.authority ??
      initialRequestCoverage(declaredRequestKinds.has(kind))) === "current";
  }

  function publishRequest(
    session: string,
    op: RequestUpsert | RequestRemoval,
  ): void {
    const index = sink.index;
    if (
      !index ||
      index.getMetadata(session)?.directory &&
        !index.snapshotEntry(session)?.deleted
    ) {
      publication.publish(
        session,
        locatedRequest(op, index?.getMetadata(session)?.directory),
      );
    }
  }

  function locatedRequest<T extends RequestUpsert | RequestRemoval>(
    op: T,
    directory?: string,
  ): T {
    if (op.op !== "form.upsert" || op.request.directory || !directory) {
      return op;
    }
    return { ...op, request: { ...op.request, directory } };
  }

  function directRequestFacts(state: RequestState, evidence = true) {
    const permissions = new Set<string>(), inputs = new Set<string>();
    const inventoryPermissions = new Set<string>();
    const livePermissions = new Set<string>();
    const staleInputs = new Set<string>();
    const permissionsFresh = requestIsCurrent(state, "permission");
    for (const [key, op] of state.present) {
      if (op.op === "permission.upsert") {
        const id = op.request.id;
        permissions.add(id);
        if (permissionsFresh && !state.stalePermissions.has(key)) {
          inventoryPermissions.add(id);
        }
        if (state.livePermissions.has(key)) livePermissions.add(id);
      } else if (
        op.op === "question.upsert" || op.request.owner.kind === "session"
      ) {
        inputs.add(op.request.id);
        if (
          (op.op === "form.upsert" && op.request.fresh === false) ||
          state.staleInputs.has(key)
        ) {
          staleInputs.add(op.request.id);
        }
      }
    }
    return {
      permissions: [...permissions],
      inputs: [...inputs],
      permissionsFresh,
      inputsFresh: requestIsCurrent(state, "form") &&
        requestIsCurrent(state, "question"),
      freshPermissions: [...inventoryPermissions],
      livePermissions: [...livePermissions],
      freshInputs: [...inputs].filter(function notStale(id) {
        return !staleInputs.has(id);
      }),
      evidence,
    };
  }

  function projectRequestAttention(
    session: string,
    state: RequestState,
    evidence = true,
  ): void {
    requestRoutes.update(session, directRequestFacts(state, evidence));
  }

  function replayRequestRoutes(id: string): void {
    if (startGeneration() !== generation) return;
    try {
      for (const session of sink.index?.descendants(id) ?? []) {
        const state = pending.get(session as SessionID);
        if (state) projectRequestAttention(session, state);
        for (const op of state?.present.values() ?? []) {
          publishRequest(session, op);
        }
        if (state?.present.size) {
          acquireRequestRoute(session, liveStream(state));
        }
      }
    } catch (error) {
      log({ report: "request-routes", session: id as SessionID, error });
    }
  }

  function liveStream(state: RequestState): StreamID | undefined {
    for (const key of state.present.keys()) {
      const stream = state.live.get(key)?.stream;
      if (stream && streams.has(stream)) return stream;
    }
  }

  function acquireRequestRoute(
    session: string,
    stream: StreamID | undefined,
  ): void {
    const index = sink.index;
    if (
      !readSession || !index || !stream || !streams.has(stream) ||
      deleted.has(session)
    ) return;
    const streamID = stream;
    const missing = [session, ...index.ancestors(session)].find(
      function missingRow(id) {
        const row = index.getMetadata(id);
        return !row || id === session && !row.directory;
      },
    );
    if (!missing || deleted.has(missing)) return;
    const earlier = routeReads.get(missing);
    if (earlier?.task || earlier && earlier.after > now()) return;
    const attempt = {
      attempts: (earlier?.attempts ?? 0) + 1,
      after: 0,
      task: undefined as Promise<void> | undefined,
    };
    const signal = routes.signal;
    routeReads.set(missing, attempt);
    attempt.task = Promise.resolve().then(function readMissing() {
      if (
        signal.aborted || startGeneration() !== generation ||
        !streams.has(streamID) || routeReads.get(missing) !== attempt ||
        deleted.has(session) || deleted.has(missing)
      ) return;
      return readSession(missing as SessionID, signal);
    }).then(function applyRoute(fact) {
      if (!fact || signal.aborted) return;
      const owner = accept(streamID, "request-route");
      if (
        !owner || routeReads.get(missing) !== attempt || deleted.has(missing) ||
        fact.id !== missing
      ) return;
      index.publicationPacket(function publishRoute() {
        sessionIndex({ stream: streamID, upsert: [fact] }, owner);
      });
    }).catch(function routeFailed(error) {
      if (!signal.aborted && routeReads.get(missing) === attempt) {
        log({ report: "request-route", session: missing as SessionID, error });
      }
    }).finally(function settleRoute() {
      if (routeReads.get(missing) !== attempt) return;
      const row = index.getMetadata(missing);
      if (row && (missing !== session || row.directory)) {
        routeReads.delete(missing);
      } else {
        attempt.task = undefined;
        attempt.after = now() +
          Math.min(5000, 100 * 2 ** Math.min(attempt.attempts, 6));
      }
    });
  }

  function listRequestViews(session?: string): RequestUpsert[] {
    synchronizeStart();
    const index = sink.index;
    const ids = session === undefined
      ? [...pending.keys()]
      : index
      ? index.descendants(session)
      : [session];
    const result: RequestUpsert[] = [];
    for (const id of ids) {
      if (
        index &&
        (!index.getMetadata(id)?.directory || index.snapshotEntry(id)?.deleted)
      ) continue;
      const directory = index?.getMetadata(id)?.directory;
      for (
        const operation of pending.get(id as SessionID)?.present.values() ?? []
      ) {
        result.push(structuredClone(locatedRequest(operation, directory)));
      }
    }
    return result;
  }

  function uncoveredRequestSessions(
    session: string,
    kind: RequestView,
  ): SessionID[] {
    synchronizeStart();
    const index = sink.index;
    const ids = index
      ? new Set([session, ...index.descendants(session)])
      : [session];
    const uncovered: SessionID[] = [];
    for (const id of ids) {
      if (index?.snapshotEntry(id)?.deleted) continue;
      if (index && id !== session && !index.getMetadata(id)?.directory) {
        continue;
      }
      const state = pending.get(id as SessionID);
      const covered = state
        ? requestIsCurrent(state, kind)
        : initialRequestCoverage(declaredRequestKinds.has(kind)) === "current";
      if (!covered) uncovered.push(id as SessionID);
    }
    return uncovered;
  }

  /** Typed absence needs complete coverage: every session in the scope is
   * placed and its inventory of this kind is current. */
  function requestsCovered(session: string, kind: RequestView): boolean {
    synchronizeStart();
    const index = sink.index;
    for (const id of index ? index.descendants(session) : [session]) {
      if (index?.snapshotEntry(id)?.deleted) continue;
      if (index && !index.getMetadata(id)?.directory) return false;
      const state = pending.get(id as SessionID);
      if (!state || !requestIsCurrent(state, kind)) return false;
    }
    return true;
  }

  async function refreshQuestions(
    session: SessionID,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!readQuestions) return;
    await readQuestions(session, signal);
    signal?.throwIfAborted();
    // A cold pull can discover the owner before its keyed route is admitted.
    // Join that same read before projecting an authoritative answer.
    await routeReads.get(session)?.task;
    signal?.throwIfAborted();
  }
  function recordPermissionFreshness(
    state: RequestState,
    key: string,
    fresh: boolean | undefined,
    stream?: StreamID,
  ): void {
    if (fresh === undefined) return;
    if (!fresh) {
      state.stalePermissions.add(key);
      retireLivePermission(state, key, stream);
      return;
    }
    state.stalePermissions.delete(key);
    // Pulls can establish coverage, but only an open stream owns live evidence.
    if (stream === undefined) return;
    const owners = state.livePermissions.get(key) ?? new Set<StreamID>();
    owners.add(stream);
    state.livePermissions.set(key, owners);
  }

  function putRequest(
    session: SessionID,
    state: RequestState,
    fact: RequestFact,
    stream?: StreamID,
  ): void {
    const op = requestFactToOp(session, fact, now());
    if (!op) return;
    if (
      op.op === "permission.upsert" && !op.request.options.length &&
      !state.missingOptions.has(fact.id)
    ) {
      state.missingOptions.add(fact.id);
      log({
        report: "requests",
        session,
        requestID: fact.id,
        message: "permission request without options",
      });
    }
    const key = requestViewKey(fact.kind, fact.id);
    if (op.op === "permission.upsert") {
      recordPermissionFreshness(state, key, fact.fresh, stream);
    } else if (fact.fresh === false) {
      state.staleInputs.add(key);
    } else {
      state.staleInputs.delete(key);
    }
    state.present.set(key, op);
    publishRequest(session, op);
  }
  function removeRequest(
    session: SessionID,
    state: RequestState,
    key: string,
  ): void {
    const prior = state.present.get(key);
    if (!prior) return;
    const requestID = prior.request.id;
    const op: RequestRemoval = prior.op === "form.upsert"
      ? { op: "form.remove", requestID }
      : {
        op: prior.op === "permission.upsert"
          ? "permission.remove"
          : "question.remove",
        requestID,
        sessionID: session,
      };
    state.present.delete(key);
    state.livePermissions.delete(key);
    state.stalePermissions.delete(key);
    state.staleInputs.delete(key);
    publishRequest(session, op);
  }
  function declaredRequestReport(
    input: RequestsReport,
  ): RequestsReport | undefined {
    const undeclared = new Set<string>();
    const upsert = input.upsert?.filter(function declared(fact) {
      if (declaredRequestKinds.has(fact.kind)) return true;
      undeclared.add(fact.kind);
      return false;
    });
    let complete = input.complete;
    if (
      complete?.kind !== undefined && !declaredRequestKinds.has(complete.kind)
    ) {
      undeclared.add(complete.kind);
      complete = undefined;
    }
    if (!undeclared.size) return input;
    log({
      report: "requests",
      session: input.session,
      stream: input.stream,
      message: `undeclared request kinds: ${[...undeclared].join(", ")}`,
    });
    if (upsert?.length || complete || input.remove?.length) {
      return { ...input, upsert, complete };
    }
  }

  async function listQuestions(
    session: SessionID,
    signal?: AbortSignal,
  ): Promise<QuestionRequest[]> {
    await refreshQuestions(session, signal);
    return listRequestViews(session).flatMap(function question(op) {
      return op.op === "question.upsert" ? [omitUndefined(op.request)] : [];
    });
  }

  function requests(report: RequestsReport): void {
    try {
      const stream = accept(report.stream, "requests");
      if (!stream || deleted.has(report.session)) return;
      const input = declaredRequestReport(report);
      if (!input) return;
      const { session } = input;
      stream.sessions.add(session);
      const state = requestState(session);
      const mark = { stream: input.stream, position: ++position };
      let formChanged = false;
      for (const fact of input.upsert ?? []) {
        if (fact.kind === "form") formChanged = true;
        state.live.set(requestViewKey(fact.kind, fact.id), mark);
        putRequest(session, state, fact, input.stream);
      }
      for (const id of input.remove ?? []) {
        if (input.view === undefined) state.removed.set(id, mark);
        else state.live.set(requestViewKey(input.view, id), mark);
        for (const [key, op] of state.present) {
          if (
            op.request.id === id && (input.view === undefined ||
              op.op === `${input.view}.upsert`)
          ) {
            if (op.op === "form.upsert") formChanged = true;
            removeRequest(session, state, key);
          }
        }
      }
      const complete = input.complete;
      if (complete) {
        for (const kind of requestViews) {
          if (
            declaredRequestKinds.has(kind) &&
            (complete.kind === undefined || complete.kind === kind)
          ) {
            state.coverage.set(kind, {
              authority: complete.authority,
              stream: input.stream,
            });
          }
        }
      }
      if (complete?.authority === "current") {
        const ids = new Set(complete.ids);
        for (const [key, op] of state.present) {
          if (
            complete.kind !== undefined && op.op !== `${complete.kind}.upsert`
          ) continue;
          const prior = state.live.get(key)?.stream;
          if (prior && prior !== input.stream && streams.has(prior)) {
            if (!ids.has(op.request.id)) {
              retireLivePermission(state, key, input.stream);
            }
            continue;
          }
          state.live.set(key, mark);
          if (!ids.has(op.request.id)) {
            if (op.op === "form.upsert") formChanged = true;
            removeRequest(session, state, key);
          }
        }
      }
      if (state.present.size) acquireRequestRoute(session, input.stream);
      projectRequestAttention(session, state);
      if (input.upsert?.length) observeAttention?.(session);
      if (formChanged) formsChanged?.();
    } catch (error) {
      log({
        report: "requests",
        stream: report.stream,
        session: report.session,
        error,
      });
    }
  }

  function requestsAtLocation(input: LocationRequestsReport): void {
    try {
      if (
        !accept(input.stream, "requests-location") ||
        !declaredRequestKinds.has("form")
      ) return;
      let forms = locationForms.get(input.directory);
      if (!forms) locationForms.set(input.directory, forms = new Map());
      const mark = { stream: input.stream, position: ++position };
      for (const fact of input.upsert ?? []) {
        const request = formRequest(fact, undefined, input.directory);
        if (
          request?.owner.kind === "location" &&
          request.directory === input.directory
        ) forms.set(request.id, { ...mark, request });
      }
      for (const id of input.remove ?? []) forms.set(id, mark);
      const complete = input.complete;
      if (
        complete?.authority === "current" &&
        (complete.kind === undefined || complete.kind === "form")
      ) {
        const retained = new Set(complete.ids);
        for (const [id, current] of forms) {
          if (current.stream === input.stream && !retained.has(id)) {
            forms.set(id, mark);
          }
        }
      }
      formsChanged?.();
    } catch (error) {
      log({ report: "requests-location", stream: input.stream, error });
    }
  }

  function formCut(): number {
    synchronizeStart();
    return position;
  }

  function mergeLocationForms(
    items: FormRequest[],
    cut: number,
    directory?: string,
  ): FormRequest[] {
    const merged = new Map(items.map(function byID(request) {
      return [request.id, request];
    }));
    for (const [path, changes] of locationForms) {
      if (directory !== undefined && directory !== path) continue;
      for (const [id, change] of changes) {
        if (change.position <= cut) continue;
        if (change.request) merged.set(id, structuredClone(change.request));
        else merged.delete(id);
      }
    }
    return [...merged.values()];
  }
  function markRequests(
    { session, kind }: Parameters<ReportBridge["markRequests"]>[0],
  ): { token: RequestToken } {
    const token = {} as RequestToken;
    try {
      synchronizeStart();
      cuts.set(token, { session, generation: generation!, position, kind });
    } catch (error) {
      log({ report: "markRequests", session, error });
    }
    return { token };
  }
  function changedAfter(
    state: RequestState,
    key: string,
    id: string,
    token: RequestCut,
  ): boolean {
    return [state.live.get(key), state.removed.get(id)].some(
      function liveAfter(hit) {
        return !!hit && hit.position > token.position &&
          streams.has(hit.stream);
      },
    );
  }
  function pullCovers(cut: RequestCut, kind: string): boolean {
    return (cut.kind === undefined || cut.kind === kind) &&
      declaredRequestKinds.has(kind) &&
      cut.position >= (requestDeclarationCuts.get(kind) ?? 0);
  }
  function applyPulledRequests(
    { session, items, token }: Parameters<
      ReportBridge["applyPulledRequests"]
    >[0],
  ): void {
    try {
      synchronizeStart();
      const cut = cuts.get(token);
      if (
        !cut || session !== cut.session || cut.generation !== generation ||
        retiredSince(session, cut.position)
      ) {
        return;
      }
      const state = requestState(session);
      const keys = new Set(items.map(function requestKey(fact) {
        return requestViewKey(fact.kind, fact.id);
      }));
      for (const [key, op] of state.present) {
        if (!pullCovers(cut, op.op.slice(0, -".upsert".length))) continue;
        if (!keys.has(key) && !changedAfter(state, key, op.request.id, cut)) {
          removeRequest(session, state, key);
        }
      }
      for (const fact of items) {
        if (!pullCovers(cut, fact.kind)) continue;
        if (
          !changedAfter(state, requestViewKey(fact.kind, fact.id), fact.id, cut)
        ) {
          putRequest(session, state, fact);
        }
      }
      if (cut.kind && pullCovers(cut, cut.kind)) {
        state.coverage.set(cut.kind, { authority: "current" });
      }
      projectRequestAttention(session, state);
    } catch (error) {
      log({ report: "applyPulledRequests", session, error });
    }
  }
  function projectAuthority(authority: ReportAuthority | undefined): void {
    if (authority !== undefined) {
      sink.projectAuthority?.(authority === "current" ? "current" : "unknown");
    }
  }

  /** Project topology is a compatibility projection; population stays exact. */
  function directorySeedTopology(
    fact: NativeDirectoryFact,
  ): ProjectSeed["topology"] {
    if (fact.owners.length !== 1 || fact.identity?.length !== 1) return;
    const { repoID, canonicalRoot, inventory } = fact.identity[0];
    if (
      repoID !== fact.owners[0] || !canonicalRoot || inventory === undefined
    ) {
      return;
    }
    const roots = [{ directory: canonicalRoot }, ...inventory];
    let leafDirectory: string | undefined;
    for (const { directory: root } of roots) {
      if (
        root && (!leafDirectory || root.length > leafDirectory.length) &&
        (fact.directory === root ||
          fact.directory.startsWith(root.endsWith("/") ? root : root + "/"))
      ) leafDirectory = root;
    }
    if (!leafDirectory) return;
    return {
      repoID,
      canonicalRoot,
      leafDirectory,
      ...(leafDirectory === canonicalRoot
        ? {}
        : { parentDirectory: canonicalRoot }),
    };
  }

  function normalizeDirectoryInventory(
    inventory: NonNullable<
      NonNullable<NativeDirectoryFact["identity"]>[number]["inventory"]
    >,
    cache: Map<
      NonNullable<
        NonNullable<NativeDirectoryFact["identity"]>[number]["inventory"]
      >,
      readonly {
        directory: string;
        kind: "worktree" | "checkout" | "unknown";
      }[]
    >,
  ) {
    let normalized = cache.get(inventory);
    if (!normalized) {
      normalized = inventory.map(function member(item) {
        return {
          directory: item.directory,
          kind: item.kind === "worktree"
            ? "worktree" as const
            : item.kind === "checkout"
            ? "checkout" as const
            : "unknown" as const,
        };
      });
      cache.set(inventory, normalized);
    }
    return normalized;
  }

  function directorySeed(
    fact: NativeDirectoryFact,
    authority: ReportAuthority | undefined,
    inventoryCache = new Map<
      NonNullable<
        NonNullable<NativeDirectoryFact["identity"]>[number]["inventory"]
      >,
      readonly {
        directory: string;
        kind: "worktree" | "checkout" | "unknown";
      }[]
    >(),
  ): ProjectSeed {
    const project = fact.owners.length === 1
      ? projectsByID.get(fact.owners[0])
      : undefined;
    const presentation = project &&
      { id: project.id, name: project.name, color: project.color };
    const nativeProject =
      project?.updated !== undefined && project.topology !== undefined
        ? { updated: project.updated, topology: project.topology }
        : undefined;
    const topology = directorySeedTopology(fact);
    return {
      directory: fact.directory,
      ...(presentation ? { presentation } : {}),
      ...(nativeProject ? { nativeProject } : {}),
      ...(topology ? { topology } : {}),
      ...(fact.identity
        ? {
          identities: fact.identity.map(function identity(item) {
            const { inventory, ...identity } = item;
            return {
              ...identity,
              ...(inventory
                ? {
                  inventory: normalizeDirectoryInventory(
                    inventory,
                    inventoryCache,
                  ),
                }
                : {}),
            };
          }),
        }
        : {}),
      ...(fact.populationUnknown ? {} : { hasSessions: fact.sessions > 0 }),
      sessionCount: fact.populationUnknown ? null : fact.sessions,
      lastActivity: fact.populationUnknown ? null : fact.updated ?? null,
      authority: fact.populationUnknown
        ? "unknown"
        : authority === "current"
        ? "current"
        : authority === "stale"
        ? "stale"
        : "unknown",
    };
  }

  function recoverProject(
    input: ProjectsReport,
    project: string,
    locations: readonly string[],
  ): void {
    if (!readProjects) {
      const affected = new Set(locations);
      for (const [directory, row] of directories) {
        if (row.owners.includes(project)) affected.add(directory);
      }
      if (affected.size) {
        for (const directory of affected) {
          sink.projectDirectoryAuthority?.(directory, "unknown");
        }
      } else projectAuthority("unknown");
      return;
    }
    if (projectRead || now() < projectReadAfter) return;
    const signal = routes.signal;
    const task = Promise.resolve().then(function read() {
      return readProjects(signal);
    }).then(function publishInventory(result) {
      if (signal.aborted || !streams.has(input.stream)) return;
      projectReadAttempts = 0;
      projects({
        stream: input.stream,
        upsert: result.projects,
        directories: {
          items: result.directories,
          complete: { authority: "current" },
        },
      });
    }).catch(function failed(error) {
      if (signal.aborted) return;
      projectReadAfter = now() +
        Math.min(5000, 100 * 2 ** Math.min(++projectReadAttempts, 6));
      log({ report: "project-inventory", error });
    }).finally(function settle() {
      if (projectRead === task) projectRead = undefined;
    });
    projectRead = task;
  }

  function projects(input: ProjectsReport): void {
    try {
      const stream = accept(input.stream, "projects");
      if (!stream) return;
      const authority = input.directories?.complete?.authority ??
        input.authority;
      const scope = input.directoryScope;
      const seeds: ProjectSeed[] = [];
      const metas: Parameters<
        NonNullable<HarnessSink["projectMetadata"]>
      >[0][] = [];
      for (const fact of input.upsert ?? []) {
        projectsByID.set(fact.id, fact);
        const presentation = {
          id: fact.id,
          name: fact.name,
          color: fact.color,
        };
        const nativeProject =
          fact.updated !== undefined && fact.topology !== undefined
            ? { updated: fact.updated, topology: fact.topology }
            : undefined;
        for (
          const directory of input.directories || input.origin !== undefined
            ? []
            : fact.directories ?? []
        ) {
          seeds.push({
            directory,
            presentation,
            nativeProject,
            sessionCount: null,
            lastActivity: null,
            authority: input.authority === "current"
              ? "current"
              : input.authority === "stale"
              ? "stale"
              : "unknown",
          });
        }
        if (nativeProject) metas.push({ presentation, ...nativeProject });
      }
      const inventoryCache = new Map<
        NonNullable<
          NonNullable<NativeDirectoryFact["identity"]>[number]["inventory"]
        >,
        readonly {
          directory: string;
          kind: "worktree" | "checkout" | "unknown";
        }[]
      >();
      for (const fact of input.directories?.items ?? []) {
        const seed = directorySeed(
          fact,
          scope === undefined || scope.includes(fact.directory)
            ? authority
            : undefined,
          inventoryCache,
        );
        directories.set(fact.directory, fact);
        seeds.push(seed);
      }
      const installed = seeds.length ? sink.projectSeeds?.(seeds) : undefined;
      projectSeedCut.after(installed, function publishProjectAuthority() {
        if (!stream.life.signal.aborted) {
          projectsAfterSeeds(input, authority, scope, metas);
        }
      });
    } catch (error) {
      log({ report: "projects", stream: input.stream, error });
    }
  }
  /** Authority and placement only describe seeds that are installed. */
  function projectsAfterSeeds(
    input: ProjectsReport,
    authority: ReportAuthority | undefined,
    scope: ProjectsReport["directoryScope"],
    metas: Parameters<NonNullable<HarnessSink["projectMetadata"]>>[0][],
  ): void {
    try {
      if (scope === undefined) projectAuthority(authority);
      if (authority === "current") {
        for (const fact of input.directories?.items ?? []) {
          if (scope === undefined || scope.includes(fact.directory)) {
            if (!fact.populationUnknown && fact.sessions > 0) {
              observeProjectPopulation?.(fact.directory);
            }
            sink.projectDirectoryAuthority?.(
              fact.directory,
              fact.populationUnknown ? "unknown" : "current",
            );
          }
        }
      }
      for (const meta of metas) {
        const source = input.origin === "edit" ? "reply" : "event";
        if (
          sink.projectMetadata?.(meta, source) === false &&
          !input.directories?.complete
        ) {
          recoverProject(
            input,
            meta.presentation.id,
            projectsByID.get(meta.presentation.id)?.directories ?? [],
          );
        }
      }
    } catch (error) {
      log({ report: "projects", stream: input.stream, error });
    }
  }
  return {
    capabilities,
    dispose,
    open,
    close,
    status,
    sessions,
    transcript,
    requests,
    requestsAtLocation,
    formCut,
    mergeLocationForms,
    projects,
    projectsSettled: function projectsSettled() {
      return projectSeedCut.settled();
    },
    markRequests,
    applyPulledRequests,
    deliveryFor,
    requestViews: listRequestViews,
    uncoveredRequestSessions,
    listQuestions,
    requestsCovered,
    refreshQuestions,
    mergeListed,
    ingestHydrated,
    observeDurableRemoval,
    hasTranscriptSnapshot,
    capturePageEdits,
    projectHeldPageMessage,
    recovery,
    releaseViewer,
    acquireViewer,
    stopTranscript,
    observeSessionRevert,
    observePageRevert,
    attachHelpers,
    messageQuestions,
  };
}

/** Internal helper-hold snapshots and helper-held updates carry no browser
 * viewer expectation and must not emit unsubscribed delivery receipts. */
export function shouldRecordUnsubscribedReceipt(options: {
  fromSnapshot: boolean;
  helperHeld: boolean;
}): boolean {
  return !options.fromSnapshot && !options.helperHeld;
}
