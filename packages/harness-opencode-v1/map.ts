// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  PartFact,
  RunStatusFact,
  SessionID,
  ToolCallFact,
} from "@otk/contract";
import type {
  NativeSessionMetadata as SessionMetadata,
  NativeSessionRead,
} from "./session-metadata.ts";
import { nativeDiff, type NativeFileDiff } from "./native-diff.ts";
import { mapTool } from "./map-tools.ts";
import {
  isPrompt,
  nativeError,
  nativeSource,
  recordPart,
  referenceSources,
  sourceRef,
} from "./records.ts";
import { taskEnvelope } from "./tool-results.ts";
import { fileImagePartID } from "./image-reads.ts";
import { outcomeTime } from "./native-outcome-time.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { permissionOptions } from "./permissions.ts";
import { hasFailureEvidence, sessionErrorMessage } from "./errors.ts";
import type { PermissionRequest } from "./pending-facts.ts";
import type {
  Info,
  RawDiff,
  RawPart,
  RawPermission,
  Session,
} from "./types.ts";
export function mapSession(session: Session): NativeSessionRead {
  return {
    id: ids.encode(session.id),
    parentID: session.parentID == null
      ? undefined
      : ids.encode(session.parentID),
    projectID: session.projectID,
    directory: session.directory,
    title: session.title,
    time: { created: session.time.created, updated: session.time.updated },
    archived: session.time.archived !== undefined,
  };
}
export function mapIndex(session: Session): SessionMetadata {
  const marker = session.metadata?.["otk.task-create"];
  return {
    id: ids.encode(session.id),
    ...(typeof marker === "string" && { taskCreateMarker: marker }),
    parentID: session.parentID == null
      ? undefined
      : ids.encode(session.parentID),
    projectID: session.projectID,
    directory: session.directory,
    title: session.title,
    ...(session.agent ? { agent: session.agent } : {}),
    timeCreated: session.time.created,
    timeUpdated: session.time.updated,
    archived: session.time.archived !== undefined,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}
/** Preserve observed runtime activity and authority across metadata updates. */
export function mergeSessionMetadataUpdate(
  mapped: SessionMetadata,
  previous?: SessionMetadata,
): SessionMetadata {
  if (!previous) return mapped;
  return {
    ...mapped,
    status: previous.status,
    retry: previous.retry,
    attention: { ...previous.attention },
    ...(previous.activityAuthority === undefined
      ? {}
      : { activityAuthority: previous.activityAuthority }),
  };
}

export interface V1LiveStatusSnapshot {
  readonly authority: "current" | "stale";
  readonly status?: SessionMetadata["status"];
  readonly retry?: SessionMetadata["retry"];
}

/** Merge a control-lane V1 session read and live status snapshot with cached
 * attention, real errorState, and coherent activity.work. */
export function mergeV1HydratedMetadata(
  mapped: SessionMetadata,
  previous: SessionMetadata | undefined,
  live: V1LiveStatusSnapshot,
  errorState?: SessionMetadata["attention"]["errorState"],
): SessionMetadata {
  const base = mergeSessionMetadataUpdate(mapped, previous);
  const resolvedErrorState = hasFailureEvidence(errorState)
    ? errorState
    : hasFailureEvidence(previous?.attention.errorState)
    ? previous!.attention.errorState
    : undefined;
  const error = resolvedErrorState
    ? sessionErrorMessage(resolvedErrorState)
    : base.attention.error;
  const attention = {
    ...base.attention,
    ...(resolvedErrorState === undefined
      ? {}
      : { errorState: resolvedErrorState }),
  };
  if (resolvedErrorState === undefined) delete attention.errorState;
  if (error) attention.error = error;
  else delete attention.error;
  const status = live.authority === "current"
    ? (live.status ?? "idle")
    : (previous?.status ?? "idle");
  const retry = live.authority === "current" ? live.retry : previous?.retry;
  let activity: SessionMetadata["activity"];
  if (live.authority === "current" && status === "idle") {
    const { completion, delivered, ...rest } = previous?.activity ?? {};
    activity = {
      ...rest,
      ...(completion !== undefined ? { completion } : {}),
      ...(delivered !== undefined ? { delivered } : {}),
      work: { keys: [], fresh: false, items: [] },
    };
  } else if (previous?.activity) {
    const { completion, delivered, work, ...rest } = previous.activity;
    activity = {
      ...rest,
      ...(completion !== undefined ? { completion } : {}),
      ...(delivered !== undefined ? { delivered } : {}),
      ...(work
        ? {
          work: live.authority === "stale" ? { ...work, fresh: false } : work,
        }
        : {}),
    };
  }
  return {
    ...base,
    timeUpdated: Math.max(mapped.timeUpdated, previous?.timeUpdated ?? 0),
    status,
    retry,
    activityAuthority: live.authority,
    ...(activity ? { activity } : {}),
    attention,
  };
}
import { reportedNumber, reportedTokens } from "./usage-values.ts";
/** Native termination evidence is separate from endpoint availability. */
export function assistantSettled(
  info: Pick<Info, "time" | "error" | "finish">,
): boolean {
  return info.time.completed !== undefined || !!info.error ||
    !!info.finish && !["tool-calls", "unknown"].includes(info.finish);
}

export type NativeMessageFact = MessageFact & { sessionID: SessionID };

export function isRealPrompt(message: MessageFact): boolean {
  return message.role === "user" && message.origin === undefined;
}

export function isAssistantTerminal(message: MessageFact): boolean {
  return message.role === "assistant" &&
    (message.terminal === true || message.time.completed !== undefined);
}

/** Loaded messages carry plugin-owned source references, never their raw source. */
export function mapMessage(
  info: Info,
  parts: RawPart[] = [],
  observed?: number,
  partMapper: (part: RawPart) => PartFact = derivePart,
  evidence: readonly RawPart[] = parts,
): NativeMessageFact {
  return referenceSources(
    deriveMessage(info, parts, observed, partMapper, evidence),
    (path) => sourceRef({ origin: "message", id: info.id, path }),
  );
}

/** V1 reports execution errors separately, through session.error. A finished
 * tool step is not the end of its run, even with a provider finish reason. */
export function nativeRunStatus(
  info: Info,
  parts: readonly RawPart[],
): RunStatusFact | undefined {
  if (info.role !== "assistant" || info.summary) return;
  const turn = {
    turnID: info.parentID ?? info.id,
    at: info.time.completed ?? info.time.created,
  };
  // The overflow notification can precede automatic compaction. Only the
  // native header written with automatic compaction disabled carries this error.
  if (info.error?.name === "ContextOverflowError" && info.finish === "error") {
    return {
      ...turn,
      state: "failed",
      cause: nativeError(info.error) ?? info.error.name,
    };
  }
  const done = info.error?.name === "MessageAbortedError" ||
    !info.error && !!info.finish &&
      !["tool-calls", "unknown", "error", "content-filter"].includes(
        info.finish,
      ) &&
      !parts.some((part) =>
        part.type === "tool" &&
        part.metadata?.providerExecuted !== true
      );
  return {
    ...turn,
    state: done ? "done" : "running",
  };
}
/** The exact derivation a Source read repeats to reach one referenced source. */
export function deriveMessage(
  info: Info,
  parts: RawPart[] = [],
  observed?: number,
  partMapper: (part: RawPart) => PartFact = derivePart,
  evidence: readonly RawPart[] = parts,
): NativeMessageFact {
  const prompt = isPrompt(info, evidence);
  const fileOrdinals = info.role === "user"
    ? new Map(
      evidence.filter((part) => part.type === "file").map((
        part,
        ordinal,
      ) => [part.id, ordinal]),
    )
    : undefined;
  const mappedParts = parts.map((part) => {
    if (prompt && part.type === "text" && !part.synthetic) {
      return derivePart(part);
    }
    const mapped = partMapper(part);
    const ordinal = fileOrdinals?.get(part.id);
    if (
      mapped.kind === "file" && ordinal !== undefined &&
      /^data:image\//i.test(mapped.url ?? "")
    ) {
      return {
        ...mapped,
        picture: { messageID: info.id, partID: fileImagePartID(ordinal) },
      };
    }
    return mapped;
  });
  const common = {
    id: info.id,
    sessionID: ids.encode(info.sessionID),
    parts: mappedParts,
    source: nativeSource(
      "message",
      info,
      mappedParts.flatMap((part) => {
        const source = "source" in part ? part.source : undefined;
        return source?.payload !== undefined &&
            ["opencode-v1/text", "opencode-v1/reasoning"].includes(source.kind)
          ? [source.payload]
          : [];
      }).join("\n"),
    ),
  };
  if (info.role === "user") {
    if (!prompt) {
      return {
        ...common,
        role: "context",
        time: { created: info.time.created },
      };
    }
    return {
      ...common,
      role: "user",
      agent: info.agent ?? undefined,
      time: { created: info.time.created },
      model: info.model
        ? { provider: info.model.providerID, model: info.model.modelID }
        : undefined,
      variant: info.model?.variant ?? undefined,
    };
  }
  if (info.summary === true) {
    const state = info.error?.name === "MessageAbortedError"
      ? "cancelled"
      : info.error
      ? "failed"
      : info.time.completed === undefined
      ? "running"
      : "completed";
    const tokens = reportedTokens(info.tokens);
    const input = (tokens.input ?? 0) + (tokens.cache.read ?? 0) +
      (tokens.cache.write ?? 0);
    const output = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
    const summaryParts = parts.some((part) => part.type === "text")
      ? parts
      : [...parts, {
        id: `${info.id}:summary`,
        sessionID: info.sessionID,
        messageID: info.id,
        type: "text",
        text: info.error?.data.message ?? "",
      }];
    common.parts = summaryParts.map((part) => {
      if (part.type !== "text") return partMapper(part);
      const row = recordPart(part);
      row.activity = {
        kindLabel: "compaction",
        layout: "boundary",
        category: "compaction",
        boundary: { key: info.parentID ?? info.id },
        // The running summary is active work: it carries its own progress.
        state: {
          key: state,
          label: state,
          facts: {
            active: state === "running",
            terminal: state !== "running",
          },
        },
        title: state === "failed"
          ? "Compaction failed"
          : state === "cancelled"
          ? "Compaction cancelled"
          : state === "running"
          ? "Compacting context"
          : "Context compacted",
        tone: state === "failed" ? "error" : "normal",
        detail: state === "failed" ? info.error?.data.message : undefined,
        tokenRange: state === "completed" && input + output > 0
          ? { from: input, to: output }
          : undefined,
        body: part.text ?? "",
        parameters: [
          { key: "state", label: "State", value: state },
          { key: "summary", label: "Summary message", value: info.id },
          ...(info.parentID
            ? [{
              key: "marker",
              label: "Compaction message",
              value: info.parentID,
            }]
            : []),
        ],
      };
      row.name = "opencode-v1/compaction-summary";
      // An unsuccessful attempt retains Source but has no copyable summary.
      if (info.error) row.content = undefined;
      return row;
    });
    return { ...common, role: "context", time: { created: info.time.created } };
  }
  if (info.error?.name === "MessageAbortedError") {
    common.parts.push({
      kind: "external",
      id: `${info.id}:interrupted`,
      name: "opencode-v1/interrupted",
      source: nativeSource("interrupted", info),
      activity: {
        kindLabel: "interruption",
        layout: "boundary",
        category: "record",
        title: "Interrupted",
        tone: "error",
        body: info.error.data.message ?? info.error.name,
      },
    });
  }
  const ends = parts.flatMap((part) =>
    part.type === "text" || part.type === "reasoning"
      ? [part.time?.end || 0]
      : part.type === "tool"
      ? [part.state?.time?.end || 0]
      : []
  ).filter((end) => end > 0);
  const recorded = ends.length
    ? ends.reduce((latest, end) => Math.max(latest, end), 0)
    : undefined;
  return {
    ...common,
    role: "assistant",
    runStatus: nativeRunStatus(info, evidence),
    ...(assistantSettled(info)
      ? {
        outcomeTime: outcomeTime({
          completed: info.time.completed,
          parts: evidence.map((part) =>
            part.type === "tool"
              ? part.state?.time?.end ?? part.state?.time?.start
              : part.time?.end ?? part.time?.start
          ),
        }),
      }
      : {}),
    ...(info.time.completed === undefined && assistantSettled(info)
      ? { terminal: true }
      : {}),
    agent: info.agent,
    replyTo: info.parentID ?? undefined,
    time: {
      created: info.time.created,
      completed: info.time.completed,
      lastOutput: info.time.completed !== undefined
        ? recorded ?? observed ?? info.time.completed
        : observed ?? recorded ?? info.time.created,
    },
    model: { provider: info.providerID!, model: info.modelID! },
    tokens: reportedTokens(info.tokens),
    cost: reportedNumber(info.cost, false),
    interrupted: info.error?.name === "MessageAbortedError",
    error: info.error
      ? {
        kind: info.error.name,
        message: info.error.data.message || info.error.name,
      }
      : undefined,
  };
}
export function mapPart(part: RawPart): PartFact {
  return referencePart(derivePart(part), part.messageID);
}
/** References any source a later shaping step attached to a loaded part. */
export function referencePart<T extends PartFact>(
  part: T,
  messageID: string,
): T {
  return referenceSources(
    part,
    (path) => sourceRef({ origin: "message", id: messageID, path }),
  );
}
export function derivePart(part: RawPart): PartFact {
  part = { ...part };
  // Non-image uploads retain their existing on-intent attachment reference,
  // not a second embedded byte copy in transcript metadata.
  const raw = part.type === "file" && !part.mime?.startsWith("image/") &&
      part.url?.startsWith("data:")
    ? {
      ...part,
      url: undefined,
      attachment: {
        sessionID: ids.encode(part.sessionID),
        messageID: part.messageID,
        partID: part.id,
      },
    }
    : part;
  return Object.assign(mapTypedPart(part), {
    source: nativeSource(
      part.type,
      raw,
      part.type === "text" || part.type === "reasoning" ? part.text : undefined,
    ),
  });
}
export function toolFact(call: ReturnType<typeof mapTool>): ToolCallFact {
  const {
    tool,
    children,
    childSessionID,
    outputContent,
    outputTruncated,
    progress: _progress,
    ...native
  } = { progress: undefined, outputTruncated: undefined, ...call };
  const task = call.output !== undefined && tool === "task"
    ? taskEnvelope(call.output)
    : undefined;
  return {
    ...native,
    kind: tool,
    outputTruncated: typeof outputTruncated === "boolean"
      ? outputTruncated
      : undefined,
    childSessionID: childSessionID as SessionID | undefined,
    children: children?.map(toolFact),
    outputContent: task
      ? {
        kind: "blocks",
        items: [{ kind: "text", format: "markdown", text: task.text }],
      }
      : outputContent,
  };
}

function mapTypedPart(part: RawPart): PartFact {
  const id = part.id;
  switch (part.type) {
    case "text":
      if (part.synthetic === true) return recordPart(part);
      return {
        ...mapStreamingShell(part),
        text: part.text ?? "",
      };
    case "reasoning":
      return {
        ...mapStreamingShell(part),
        text: part.text || "",
      };
    case "tool":
      return { kind: "tool", id, call: toolFact(mapTool(part)) };
    case "file":
      return {
        kind: "file",
        id,
        name: part.filename || part.source?.path || "file",
        mime: part.mime!,
        url: part.mime?.startsWith("image/") ? part.url : undefined,
        path: part.source?.path ?? undefined,
        range: part.source?.range
          ? {
            start: part.source.range.start.line,
            end: part.source.range.end.line,
          }
          : undefined,
      };
    case "agent":
      return { kind: "agent", id, name: part.name! };
    case "compaction":
    case "snapshot":
    case "patch":
    case "step-start":
    case "step-finish":
    default:
      return recordPart(part);
  }
}
/** Identity/time metadata only; the stream producer owns text parsing. */
export function mapStreamingShell(
  part: RawPart,
): PartFact & { kind: "text" | "reasoning" } {
  if (part.type === "text") {
    return {
      kind: "text",
      id: part.id,
      synthetic: part.synthetic ?? false,
    };
  }
  if (part.type !== "reasoning") throw new Error("Not a streaming text part");
  return {
    kind: "reasoning",
    id: part.id,
    time: { start: part.time!.start, end: part.time?.end },
    title: typeof part.metadata?.title === "string"
      ? part.metadata.title
      : undefined,
  };
}

/** Source metadata is derived only when an HTTP observation owns the view. */
export function textCheckpoint(part: RawPart): {
  text: string;
  source?: PartFact["source"];
} {
  const text = part.text ?? "";
  return {
    text,
    source: referencePart({
      ...mapStreamingShell(part),
      source: nativeSource(part.type, { ...part, text }, text),
    }, part.messageID).source,
  };
}
export function mapDiffs(diffs: RawDiff[]): NativeFileDiff[] {
  return diffs.flatMap((diff) => {
    if (diff.patch) {
      return nativeDiff(diff.patch).map((file) => ({
        ...file,
        path: diff.file || file.path,
        status: diff.status || file.status,
      }));
    }
    return [{
      path: diff.file || undefined,
      status: diff.status || "unknown",
      additions: diff.additions,
      deletions: diff.deletions,
      hunks: [],
    }];
  });
}
export function mapPermission(
  request: RawPermission,
  now: number = Date.now(),
): PermissionRequest {
  const metadata = request.metadata;
  const text = (key: string) =>
    typeof metadata[key] === "string" ? metadata[key] as string : undefined;
  return {
    id: request.id,
    sessionID: ids.encode(request.sessionID),
    kind: request.permission,
    title: request.permission,
    patterns: [...request.patterns],
    toolCall: request.tool?.callID,
    alwaysPatterns: [...request.always],
    options: permissionOptions,
    time: now,
    detail: request.permission === "bash"
      ? {
        kind: "bash",
        command: text("command") || request.patterns.join("\n"),
        cwd: text("cwd"),
      }
      : request.permission === "edit" && text("diff")
      ? { kind: "edit", files: nativeDiff(text("diff")!) }
      : { kind: "generic", summary: request.patterns.join(", ") },
  };
}
