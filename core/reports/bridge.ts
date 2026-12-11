// SPDX-License-Identifier: LGPL-3.0-only
import { markdown } from "@otk/content";
import type {
  ActivityFact,
  DeliveryFact,
  MessageFact,
  PartFact,
  ProjectsReport,
  ReportAuthority,
  ReportPort,
  RequestFact,
  RequestsReport,
  RunStatusFact,
  SessionFact,
  SessionID,
  SessionsReport,
  StatusReport,
  StreamID,
  ToolCallFact,
  ToolResultFact,
  TranscriptAppend,
  TranscriptPartKey,
  TranscriptReport,
  TranscriptSnapshot,
} from "@otk/contract";
import type {
  HarnessSink,
  ProjectSeed,
  TextPartIdentity,
  TranscriptIngress,
} from "@otk/harness";
import { promptTextBlocks } from "@otk/protocol";
import type {
  ContentOp,
  HarnessState,
  Message,
  Part,
  RunStatus,
  SessionMetadata,
  ToolCall,
  ToolResult,
} from "@otk/protocol";

type Publication = Pick<
  TranscriptIngress,
  | "checkpoint"
  | "publish"
  | "open"
  | "append"
  | "partEnded"
  | "replyOpened"
  | "replyEnded"
  | "sessionEnded"
  | "invalidate"
  | "release"
  | "observeOutput"
>;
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
  publication: Publication;
  now(): number;
  startGeneration(): number;
  diagnostic(value: Diagnostic): void;
}

type Delivery = Pick<DeliveryFact, "message" | "state">;
declare const cutToken: unique symbol;
type RequestToken = { readonly [cutToken]: true };
interface RequestCut {
  readonly generation: number;
  readonly session: SessionID;
  readonly position: number;
}
export interface ReportBridge extends ReportPort {
  readonly capabilities: ReadonlySet<string>;
  markRequests(input: { session: SessionID }): { token: RequestToken };
  applyPulledRequests(
    input: { session: SessionID; items: RequestFact[]; token: RequestToken },
  ): void;
  deliveryFor(
    input: { session: SessionID; correlation: string },
  ): Delivery | undefined;
}

/** Normalize only the legacy presentation; the opaque identity stays intact. */
export function sessionFactToMetadata(fact: SessionFact): SessionMetadata {
  return {
    id: fact.id,
    parentID: fact.parentID,
    directory: fact.workspace?.kind === "directory"
      ? fact.workspace.path ?? ""
      : "",
    projectID: fact.nativeProject ?? "",
    // Legacy V2 metadata.ts:70,76,134-145.
    title: fact.title ?? "Untitled session",
    timeCreated: fact.created ?? 0,
    timeUpdated: fact.updated ?? 0,
    archived: fact.archived ?? false,
    checkoutRoot: fact.checkoutRoot,
    agent: fact.agent,
    status: fact.activity?.state === "busy"
      ? "busy"
      : fact.activity?.state === "retrying"
      ? "retry"
      : "idle",
    activityAuthority: fact.activityAuthority === "current"
      ? "current"
      : fact.activityAuthority === "stale"
      ? "stale"
      : "unknown",
    retry: fact.retry,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

/** Preserve the legacy message envelope and delegate all text rendering. */
export function messageFactToMessage(
  sessionID: SessionID,
  fact: MessageFact,
): Message {
  const { id, source, sourceOrder } = fact;
  const base = {
    id,
    source,
    sourceOrder,
    sessionID,
    time: { created: fact.time.created },
    parts: fact.parts.map(function convert(part) {
      return partFactToPart(part, fact.role, fact.time.created);
    }),
  };
  const model = fact.model &&
    { model: fact.model.model, provider: fact.model.provider ?? "" };
  if (fact.role === "assistant") {
    // Legacy V2 classify.ts:359-360 uses unknown (null) cost and token counts.
    return {
      ...base,
      role: "assistant",
      agent: fact.agent ?? "",
      model: model ?? { provider: "", model: "" },
      time: {
        ...base.time,
        completed: fact.time.completed,
        lastOutput: fact.time.lastOutput ?? fact.time.created,
      },
      terminal: fact.terminal,
      replyTo: fact.replyTo,
      runStatus: runStatusFor(fact.runStatus),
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
    };
  }
  return {
    ...base,
    role: "context",
    replyTo: fact.replyTo,
    revert: fact.revert,
    runStatus: runStatusFor(fact.runStatus),
  };
}

function runStatusFor(fact?: RunStatusFact): RunStatus | undefined {
  if (!fact) return;
  const { turnID, at, state, attempt, cause } = fact;
  if (state === "running") return { turnID, at, state: "running" };
  if (state === "done") return { turnID, at, state: "done" };
  if (state === "failed" && cause !== undefined) {
    return { turnID, at, state: "failed", cause };
  }
  if (state === "retrying" && attempt !== undefined && cause !== undefined) {
    return { turnID, at, state: "retrying", attempt, cause };
  }
}

function toolResultFor(fact?: ToolResultFact): ToolResult | undefined {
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
  if (kind === "blocks" && text !== undefined) {
    return { kind: "blocks", blocks: markdown(text) };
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
    case "external":
      return {
        ...base,
        kind: "external",
        name: fact.name ?? kind,
        data: fact.data,
        content: fact.content,
        runAttempt: fact.runAttempt,
      };
    case "tool":
      if (fact.call) {
        return { ...base, kind: "tool", call: toolCallFor(fact.call) };
      }
      break;
  }
  return { ...base, kind: "unknown", label: fact.label ?? kind };
}

type RequestUpsert = Extract<
  ContentOp,
  { op: "permission.upsert" | "question.upsert" | "form.upsert" }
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
      const directory = fact.directory ?? fact.owner?.directory ?? "";
      return {
        op: "form.upsert",
        request: {
          id,
          directory,
          title: fact.title ?? "",
          fields: (fact.fields ?? []) as Extract<
            RequestUpsert,
            { op: "form.upsert" }
          >["request"]["fields"],
          owner: fact.owner?.kind === "location"
            ? { kind: "location", directory }
            : { kind: "session", sessionID },
        },
      };
    }
  }
}

/** Interim mapping, plan 1ab addendum 2. Step 2 adds unavailable to the wire. */
export function legacyStateFor(
  report: StatusReport,
): { state?: HarnessState; error?: { code: string; message: string } } {
  const { state, problem } = report;
  const error = problem
    ? { code: problem.code, message: problem.text }
    : undefined;
  switch (state) {
    case undefined:
      return { state: undefined, error };
    case "connecting":
      return { state: "connecting", error };
    case "connected":
      return { state: "connected", error };
    case "reconnecting":
      return { state: "reconnecting", error };
    case "unavailable":
      return {
        state: "reconnecting",
        error: error ?? { code: "unavailable", message: "Not available here" },
      };
    default:
      return {
        state: "reconnecting",
        error: error ??
          { code: "unknown-status", message: "Not available here" },
      };
  }
}

interface TrackedPart {
  identity: TextPartIdentity;
  text: string;
  open: boolean;
  applied: Map<number, string>;
}
interface Stream {
  generation: number;
  sessions: Set<SessionID>;
}
interface Transcript {
  stream: StreamID;
  parts: Map<string, TrackedPart>;
  settling: Set<string>;
  invalid: boolean;
}
interface RequestState {
  present: Map<string, RequestUpsert>;
  live: Map<string, { position: number; stream: StreamID }>;
  missingOptions: Set<string>;
}

type MessageOrder = Pick<Message, "id" | "time" | "sourceOrder">;
interface KnownMessage extends Omit<MessageOrder, "time"> {
  time?: MessageOrder["time"];
  parts: Set<string>;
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

export function createReportBridge(
  { sink, publication, now, startGeneration, diagnostic }: ReportBridgeOptions,
): ReportBridge {
  let generation: number | undefined;
  let serial = 0, dropped = 0, position = 0;
  const streams = new Map<StreamID, Stream>();
  const metadata = new Map<
    SessionID,
    { stream: StreamID; value: SessionMetadata }
  >();
  const transcripts = new Map<SessionID, Transcript>();
  const messages = new Map<SessionID, Map<string, KnownMessage>>();
  const delivery = new Map<SessionID, Map<string, Delivery>>();
  const pending = new Map<SessionID, RequestState>();
  const cuts = new WeakMap<RequestToken, RequestCut>();
  const capabilities = new Set<string>();

  function log(value: Diagnostic): void {
    try {
      diagnostic(value);
    } catch { /* Diagnostics must not throw to the adapter. */ }
  }
  function synchronizeStart(): void {
    const next = startGeneration();
    if (next === generation) return;
    generation = next;
    streams.clear();
    metadata.clear();
    transcripts.clear();
    delivery.clear();
    pending.clear();
    capabilities.clear();
    position = 0;
  }
  function accept(id: StreamID, report: string): Stream | undefined {
    synchronizeStart();
    const stream = streams.get(id);
    if (stream?.generation === generation) return stream;
    log({ report, stream: id, dropped: ++dropped });
  }
  function open(
    _input: Parameters<ReportPort["open"]>[0],
  ): { stream: StreamID } {
    const stream = `s${++serial}`;
    try {
      synchronizeStart();
      streams.set(stream, { generation: generation!, sessions: new Set() });
    } catch (error) {
      log({ report: "open", stream, error });
    }
    return { stream };
  }
  function close({ stream }: Parameters<ReportPort["close"]>[0]): void {
    try {
      const owner = accept(stream, "close");
      if (!owner) return;
      streams.delete(stream);
      for (const id of owner.sessions) {
        const indexed = metadata.get(id), view = transcripts.get(id);
        if (indexed?.stream === stream) {
          indexed.value = { ...indexed.value, activityAuthority: "stale" };
          sink.indexUpsert(indexed.value);
        }
        if (!view || view.stream === stream) {
          transcripts.delete(id);
          delivery.delete(id);
          publication.release(id);
        }
      }
    } catch (error) {
      log({ report: "close", stream, error });
    }
  }
  function statusState(input: StatusReport): ReturnType<typeof legacyStateFor> {
    const result = legacyStateFor(input);
    if (result.state) sink.connection(result.state);
    return result;
  }
  function statusProblem(result: ReturnType<typeof legacyStateFor>): void {
    if (result.error) sink.error?.(result.error);
  }
  function statusCapabilities(values: readonly string[] | undefined): void {
    if (values === undefined) return;
    capabilities.clear();
    for (const value of values) capabilities.add(value);
    sink.capabilitiesChanged?.();
  }
  function status(input: StatusReport): void {
    try {
      synchronizeStart();
      statusProblem(statusState(input));
      statusCapabilities(input.capabilities);
    } catch (error) {
      log({ report: "status", error });
    }
  }
  function sessionIndex(input: SessionsReport, stream: Stream): void {
    const upserts = new Map<SessionID, SessionMetadata>();
    for (const fact of input.upsert ?? []) {
      const value = sessionFactToMetadata(fact);
      stream.sessions.add(fact.id);
      metadata.set(fact.id, { stream: input.stream, value });
      upserts.set(fact.id, value);
    }
    for (const id of input.remove ?? []) {
      upserts.delete(id);
      stream.sessions.delete(id);
      metadata.delete(id);
      transcripts.delete(id);
      messages.delete(id);
      delivery.delete(id);
      pending.delete(id);
      sink.indexRemove(id);
    }
    if (input.complete?.authority === "current") {
      const rows: SessionMetadata[] = [];
      for (const id of input.complete.ids) {
        const row = metadata.get(id)?.value;
        if (row) rows.push(row);
        stream.sessions.add(id);
        upserts.delete(id);
      }
      sink.indexReset(rows);
    }
    for (const value of upserts.values()) sink.indexUpsert(value);
  }
  function sessionActivity(input: ActivityFact[], stream: Stream): void {
    for (const fact of input) {
      const { session, reply, state, outcome } = fact;
      stream.sessions.add(session);
      if (state === "busy" && reply) publication.replyOpened(session, reply);
      if (state === "idle" || state === "ended") {
        if (reply) publication.replyEnded(session, reply);
        if (state === "idle") publication.sessionEnded(session, "idle");
        else if (outcome === "idle") publication.sessionEnded(session, "idle");
        else if (outcome === "error") {
          publication.sessionEnded(session, "error");
        } else if (outcome === "aborted") {
          publication.sessionEnded(session, "aborted");
        }
      }
    }
  }
  function sessionBootstrap(bootstrapped: true | undefined): void {
    if (bootstrapped) sink.bootstrapComplete();
  }
  function sessions(input: SessionsReport): void {
    try {
      const stream = accept(input.stream, "sessions");
      if (!stream) return;
      sessionIndex(input, stream);
      sessionActivity(input.activity ?? [], stream);
      sessionBootstrap(input.bootstrapped);
    } catch (error) {
      log({ report: "sessions", stream: input.stream, error });
    }
  }
  function key(message: string, part: string): string {
    return JSON.stringify([message, part]);
  }
  function track(
    view: Transcript,
    message: string,
    fact: PartFact,
    projected: Part,
  ): void {
    const id = key(message, fact.id);
    if (projected.kind !== "text" && projected.kind !== "reasoning") {
      view.parts.delete(id);
      return;
    }
    const { blocks: _blocks, ...identity } = projected;
    view.parts.set(id, {
      identity,
      text: fact.text ?? "",
      open: false,
      applied: new Map(),
    });
  }
  function knownMessages(session: SessionID): Map<string, KnownMessage> {
    let known = messages.get(session);
    if (!known) messages.set(session, known = new Map());
    return known;
  }
  function publishMessage(
    session: SessionID,
    fact: MessageFact,
    view: Transcript,
  ): void {
    const message = messageFactToMessage(session, fact);
    for (let i = 0; i < fact.parts.length; i++) {
      track(view, fact.id, fact.parts[i], message.parts[i]);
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
    publication.publish(session, { op: "message.upsert", message });
    for (const part of message.parts) {
      if (view.settling.has(key(message.id, part.id))) {
        transcriptEnded(session, view, [{
          message: message.id,
          part: part.id,
        }]);
      }
    }
    const known = knownMessages(session);
    const parts = known.get(message.id)?.parts ?? new Set<string>();
    for (const part of message.parts) parts.add(part.id);
    known.set(message.id, {
      id: message.id,
      time: message.time,
      sourceOrder: message.sourceOrder,
      parts,
    });
  }
  function transcriptSnapshot(input: TranscriptReport, view: Transcript): void {
    if (!input.snapshot) return;
    view.invalid = false;
    const removals = snapshotRemovals(
      messages.get(input.session) ?? new Map(),
      input.snapshot,
    );
    transcriptChanges({
      ...input,
      snapshot: undefined,
      upsert: undefined,
      remove: removals,
    }, view);
    publication.checkpoint(input.session);
    for (const fact of input.snapshot.messages) {
      publishMessage(input.session, fact, view);
    }
  }
  function transcriptChanges(input: TranscriptReport, view: Transcript): void {
    for (const fact of input.upsert?.messages ?? []) {
      publishMessage(input.session, fact, view);
    }
    for (const { message, part } of input.upsert?.parts ?? []) {
      const projected = partFactToPart(part, undefined, now());
      track(view, message, part, projected);
      publication.publish(input.session, {
        op: "part.upsert",
        messageID: message,
        part: projected,
      });
      if (view.settling.has(key(message, part.id))) {
        transcriptEnded(input.session, view, [{ message, part: part.id }]);
      }
      const known = knownMessages(input.session);
      const owner = known.get(message) ??
        { id: message, parts: new Set<string>() };
      owner.parts.add(part.id);
      known.set(message, owner);
    }
    for (const { message, part } of input.remove?.parts ?? []) {
      view.parts.delete(key(message, part));
      view.settling.delete(key(message, part));
      publication.publish(input.session, {
        op: "part.remove",
        messageID: message,
        partID: part,
      });
      messages.get(input.session)?.get(message)?.parts.delete(part);
    }
    for (const message of input.remove?.messages ?? []) {
      for (const id of view.parts.keys()) {
        if (id.startsWith(`[${JSON.stringify(message)},`)) {
          view.parts.delete(id);
        }
      }
      for (const id of view.settling) {
        if (id.startsWith(`[${JSON.stringify(message)},`)) {
          view.settling.delete(id);
        }
      }
      publication.publish(input.session, {
        op: "message.remove",
        messageID: message,
      });
      messages.get(input.session)?.delete(message);
    }
  }
  function transcriptInvalid(session: SessionID, from?: string): void {
    if (from !== undefined) {
      sink.heldRepair?.(session, { kind: "message", messageID: from });
    }
    sink.invalidate(publication.invalidate(session));
  }
  function transcriptAppend(
    session: SessionID,
    view: Transcript,
    appends: TranscriptAppend[],
  ): void {
    for (const append of appends) {
      if (view.invalid) return;
      const part = view.parts.get(key(append.message, append.part));
      if (part?.applied.get(append.offset) === append.text) continue;
      if (part && append.offset === part.text.length) {
        if (!part.open) {
          publication.open(
            session,
            append.message,
            part.identity,
            part.text + append.text,
          );
        } else if (
          !publication.append(session, append.message, append.part, append.text)
        ) {
          view.invalid = true;
        }
        if (!view.invalid) {
          part.open = true;
          part.applied.set(append.offset, append.text);
          part.text += append.text;
          continue;
        }
      }
      // No previous identity is an unknown transcript change (G4). Match
      // existing recovery rather than assuming a text/reasoning kind from an ID.
      view.invalid = true;
      transcriptInvalid(session);
      log({ report: "transcript.append", stream: view.stream, session });
    }
  }
  function transcriptEnded(
    session: SessionID,
    view: Transcript,
    ended: TranscriptPartKey[],
  ): void {
    for (const { message, part } of ended) {
      const id = key(message, part);
      const tracked = view.parts.get(id);
      if (!tracked) {
        view.settling.add(id);
        continue;
      }
      publication.partEnded(session, message, tracked.identity, tracked.text);
      view.settling.delete(id);
      tracked.open = false;
    }
  }
  function transcriptState(input: TranscriptReport): void {
    const { state, session } = input;
    if (!state) return;
    const { selection, revert, todos, diff } = state;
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
    if (revert) {
      publication.publish(
        session,
        { ...revert, op: "session.revert" } as Extract<
          ContentOp,
          { op: "session.revert" }
        >,
      );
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
      if (!stream) return;
      stream.sessions.add(session);
      let view = transcripts.get(session);
      if (view && view.stream !== input.stream && !input.snapshot) return;
      if (!view || view.stream !== input.stream) {
        delivery.delete(session);
        view = {
          stream: input.stream,
          parts: new Map(),
          settling: new Set(),
          invalid: false,
        };
        transcripts.set(session, view);
      }
      transcriptSnapshot(input, view);
      transcriptChanges(input, view);
      transcriptAppend(session, view, input.append ?? []);
      transcriptEnded(session, view, input.ended ?? []);
      transcriptState(input);
      if (input.invalid) {
        view.invalid = true;
        transcriptInvalid(session, input.invalid.from);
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
        missingOptions: new Set<string>(),
      };
    pending.set(session, state);
    return state;
  }
  function putRequest(
    session: SessionID,
    state: RequestState,
    fact: RequestFact,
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
    publication.publish(session, op);
    state.present.set(fact.id, op);
  }
  function removeRequest(
    session: SessionID,
    state: RequestState,
    requestID: string,
  ): void {
    const prior = state.present.get(requestID);
    if (!prior) return;
    const op: Extract<
      ContentOp,
      { op: "form.remove" | "permission.remove" | "question.remove" }
    > = prior.op === "form.upsert" ? { op: "form.remove", requestID } : {
      op: prior.op === "permission.upsert"
        ? "permission.remove"
        : "question.remove",
      requestID,
      sessionID: session,
    };
    publication.publish(session, op);
    state.present.delete(requestID);
  }
  function requests(input: RequestsReport): void {
    try {
      const stream = accept(input.stream, "requests");
      if (!stream) return;
      const { session } = input;
      stream.sessions.add(session);
      const state = requestState(session);
      const mark = { stream: input.stream, position: ++position };
      for (const fact of input.upsert ?? []) {
        state.live.set(fact.id, mark);
        putRequest(session, state, fact);
      }
      for (const id of input.remove ?? []) {
        state.live.set(id, mark);
        removeRequest(session, state, id);
      }
      if (input.complete?.authority === "current") {
        const ids = new Set(input.complete.ids);
        for (const id of state.present.keys()) {
          if (state.live.get(id)?.stream !== input.stream) continue;
          state.live.set(id, mark);
          if (!ids.has(id)) removeRequest(session, state, id);
        }
      }
    } catch (error) {
      log({
        report: "requests",
        stream: input.stream,
        session: input.session,
        error,
      });
    }
  }
  function markRequests(
    { session }: Parameters<ReportBridge["markRequests"]>[0],
  ): { token: RequestToken } {
    const token = {} as RequestToken;
    try {
      synchronizeStart();
      cuts.set(token, { session, generation: generation!, position });
    } catch (error) {
      log({ report: "markRequests", session, error });
    }
    return { token };
  }
  function changedAfter(
    state: RequestState,
    id: string,
    token: RequestCut,
  ): boolean {
    const hit = state.live.get(id);
    return !!hit && hit.position > token.position && streams.has(hit.stream);
  }
  function applyPulledRequests(
    { session, items, token }: Parameters<
      ReportBridge["applyPulledRequests"]
    >[0],
  ): void {
    try {
      synchronizeStart();
      const cut = cuts.get(token);
      if (!cut || session !== cut.session || cut.generation !== generation) {
        return;
      }
      const state = requestState(session);
      const ids = new Set(items.map(function id(fact) {
        return fact.id;
      }));
      for (const id of state.present.keys()) {
        if (!ids.has(id) && !changedAfter(state, id, cut)) {
          removeRequest(session, state, id);
        }
      }
      for (const fact of items) {
        if (!changedAfter(state, fact.id, cut)) {
          putRequest(session, state, fact);
        }
      }
    } catch (error) {
      log({ report: "applyPulledRequests", session, error });
    }
  }
  function projectAuthority(authority: ReportAuthority | undefined): void {
    if (authority !== undefined) {
      sink.projectAuthority?.(authority === "current" ? "current" : "unknown");
    }
  }
  function projects(input: ProjectsReport): void {
    try {
      if (!accept(input.stream, "projects")) return;
      projectAuthority(input.authority);
      const seeds: ProjectSeed[] = [];
      const metas: Parameters<
        NonNullable<HarnessSink["projectMetadata"]>
      >[0][] = [];
      for (const fact of input.upsert ?? []) {
        const presentation = {
          id: fact.id,
          name: fact.name,
          color: fact.color,
        };
        const nativeProject =
          fact.updated !== undefined && fact.topology !== undefined
            ? { updated: fact.updated, topology: fact.topology }
            : undefined;
        for (const directory of fact.directories ?? []) {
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
      if (seeds.length) sink.projectSeeds?.(seeds);
      for (const meta of metas) sink.projectMetadata?.(meta, "event");
    } catch (error) {
      log({ report: "projects", stream: input.stream, error });
    }
  }
  return {
    capabilities,
    open,
    close,
    status,
    sessions,
    transcript,
    requests,
    projects,
    markRequests,
    applyPulledRequests,
    deliveryFor,
  };
}
