// SPDX-License-Identifier: LGPL-3.0-only
import { outcomeTime } from "./native-outcome-time.ts";
import type { NativeSessionView } from "./session-view.ts";
import { nativeSource, referenceSources, sourceRef } from "./native-source.ts";
import { fileImagePartID } from "./image-reads.ts";
import type { TokenFact } from "@otk/contract";
import type {
  Activity,
  ActivityParameter,
  ActivityState,
  ExternalPart,
  Message,
  NativePart,
  RunStatus,
  TextIdentity,
} from "./native-transcript-content.ts";
import type { NativeMessage, NativeSession } from "./messages.ts";
import { session } from "./metadata.ts";
import { mapTool, shellFailure } from "./tool-interpretation.ts";
import { subagentBody } from "./tool-results.ts";
import { helperFailure } from "./request-failure.ts";
import { opencodeV2SessionID as ids, optionalSessionID } from "./ids.ts";
import type { V2Event } from "./stream.ts";
export {
  mapFileDiffs,
  mapTool,
  sharedToolName,
  toolTitle,
} from "./tool-interpretation.ts";
export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
export const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
export function millis(value: unknown): number {
  return typeof value === "number"
    ? value
    : typeof value === "string"
    ? Date.parse(value) || 0
    : 0;
}
export const reported = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
    ? value
    : null;
export function tokens(value: unknown): TokenFact {
  const t = record(value), c = record(t.cache);
  const count = (v: unknown): number | null =>
    Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : null;
  return {
    input: count(t.input),
    output: count(t.output),
    reasoning: count(t.reasoning),
    cache: { read: count(c.read), write: count(c.write) },
  };
}
export function completeTokens(
  value: unknown,
): TokenFact<number> | undefined {
  const t = tokens(value);
  return t.input !== null && t.output !== null && t.reasoning !== null &&
      t.cache.read !== null && t.cache.write !== null
    ? {
      input: t.input,
      output: t.output,
      reasoning: t.reasoning,
      cache: { read: t.cache.read, write: t.cache.write },
    }
    : undefined;
}
export function mapSession(
  raw: NativeSession,
): NativeSessionView {
  return {
    ...session(raw),
    selection: {
      agent: raw.agent ?? undefined,
      model: raw.model
        ? { provider: raw.model.providerID, model: raw.model.id }
        : undefined,
      variant: raw.model?.variant ?? undefined,
    },
    ...(raw.revert
      ? {
        revert: {
          boundaryID: raw.revert.messageID,
          messageIDs: [],
          files: (raw.revert.files ?? []).map((f) => ({
            path: f.file,
            additions: f.additions,
            deletions: f.deletions,
          })),
        },
      }
      : {}),
  };
}
export function partID(
  messageID: string,
  kind: "text" | "reasoning" | "tool",
  ordinal: number | string,
): string {
  return `${messageID}:${kind}:${ordinal}`;
}
export function preview(value: unknown): string {
  return (typeof value === "string" ? value : JSON.stringify(value) ?? "")
    .slice(0, 16384);
}
export function errorText(error: unknown): string {
  const e = record(error);
  return text(e.message) ?? text(e._tag) ?? "Native operation failed";
}
export interface MessageContext {
  terminal?: boolean;
  /** True when the turn is followed by an `idle` row or subsequent turn anchor. */
  turnSettled?: boolean;
  order: number;
  replyTo?: string;
  /** Explicit native message/step parent, never a newer prompt fallback. */
  nativeParent?: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
}
/** Native termination evidence is separate from endpoint availability. */
export function assistantSettled(
  raw: { time: { completed?: unknown }; error?: unknown; finish?: unknown },
): boolean {
  return raw.time.completed != null || !!raw.error ||
    typeof raw.finish === "string" && !!raw.finish &&
      !["tool-calls", "unknown"].includes(raw.finish);
}

/** Whether a completed non-retrying assistant row belongs to an already-settled
 * turn (followed by `idle` or a subsequent turn anchor). */
export function assistantTurnSettled(
  raw: Extract<NativeMessage, { type: "assistant" }>,
  context: Pick<MessageContext, "terminal" | "turnSettled">,
): boolean {
  return context.turnSettled === true && !raw.retry &&
    (context.terminal === true || assistantSettled(raw));
}

/** A step's terminal error is attempt evidence, never a terminal execution. */
export function nativeRunStatus(
  raw: NativeMessage,
  context: MessageContext,
): RunStatus | undefined {
  if (raw.type === "idle" && context.replyTo) {
    const turn = { turnID: context.replyTo, at: millis(raw.time.created) };
    return raw.outcome === "failed"
      ? { ...turn, state: "failed", cause: errorText(raw.error) }
      : { ...turn, state: "done" };
  }
  if (raw.type !== "assistant") return;
  const turnID = text(record(raw.metadata).parentID) ?? context.nativeParent ??
    context.replyTo ?? raw.id;
  if (raw.retry) {
    return {
      turnID,
      at: millis(raw.time.completed ?? raw.time.created),
      state: "retrying",
      attempt: raw.retry.attempt,
      cause: errorText(raw.retry.error),
    };
  }
  if (assistantTurnSettled(raw, context)) {
    return {
      turnID,
      at: millis(raw.time.completed ?? raw.time.created),
      state: "done",
    };
  }
  return { turnID, at: millis(raw.time.created), state: "running" };
}
/** Outcome instants do not depend on having measured model working intervals. */
function nativeOutcomeTime(raw: NativeMessage) {
  const message = record(raw), time = record(message.time);
  const error = record(message.error), errorTime = record(error.time);
  const clock = (value: unknown) =>
    typeof value === "number"
      ? value
      : typeof value === "string"
      ? Date.parse(value)
      : undefined;
  return outcomeTime({
    completed: clock(time.completed),
    error: clock(
      typeof error.time === "number"
        ? error.time
        : errorTime.completed ?? errorTime.created,
    ),
    parts: [
      clock(time.streamed),
      ...(Array.isArray(message.content) ? message.content : []).map((part) => {
        const time = record(record(part).time);
        return clock(time.completed ?? time.created);
      }),
    ],
    // These records are terminal events, not assistant start clocks.
    event: raw.type === "idle" || raw.type === "synthetic"
      ? clock(time.created)
      : undefined,
  });
}
/** Total native-record classifier. Snapshot, live, inbox and recovery use it. */
export const interruptionRecord = "opencode-v2/interrupted";

export function mapMessage(
  raw: NativeMessage,
  sessionID: string,
  context: MessageContext,
  textPart?: (
    shell: TextIdentity,
    text: string,
    ended: boolean,
  ) => NativePart,
): Message {
  const message = deriveMessage(raw, sessionID, context, textPart);
  if (message.role === "assistant" || message.role === "context") {
    const status = nativeRunStatus(raw, context);
    if (status) message.runStatus = status;
  }
  if (message.role === "assistant") {
    if (
      context.terminal === true ||
      raw.type === "assistant" && assistantSettled(raw)
    ) {
      message.outcomeTime = nativeOutcomeTime(raw);
    }
  } else if (
    message.role === "context" &&
    message.parts.some((part) =>
      part.kind === "external" && part.activity?.state?.facts.terminal === true
    )
  ) {
    message.outcomeTime = nativeOutcomeTime(raw);
  }
  return message;
}
function deriveMessage(
  raw: NativeMessage,
  sessionID: string,
  context: MessageContext,
  textPart?: Parameters<typeof mapMessage>[3],
): Message {
  const common = {
    id: raw.id,
    sessionID,
    sourceOrder: context.order,
    time: { created: millis(raw.time.created) },
    source: nativeSource(raw.type, raw, "text" in raw ? raw.text : undefined),
  };
  if (raw.type === "assistant") {
    const ordinals = { text: 0, reasoning: 0 };
    const parts: NativePart[] = [
      {
        kind: "step",
        id: `${raw.id}:start`,
        phase: "start",
        source: nativeSource("assistant", raw),
      },
      ...raw.content.map((p, index): NativePart => {
        if (p.type === "tool") {
          return {
            kind: "tool",
            id: partID(raw.id, "tool", p.id),
            call: mapTool(p, raw.id),
            source: nativeSource("tool", p),
          };
        }
        if (p.type !== "text" && p.type !== "reasoning") {
          return {
            kind: "external",
            id: `${raw.id}:external:${index}`,
            name: text(record(p).type) ?? "content",
            data: preview(p),
            source: nativeSource(text(record(p).type) ?? "content", p),
          };
        }
        const id = partID(raw.id, p.type, ordinals[p.type]++);
        const shell = p.type === "text"
          ? {
            kind: "text" as const,
            id,
            synthetic: false,
            source: nativeSource(p.type, p, p.text),
          }
          : {
            kind: "reasoning" as const,
            id,
            source: nativeSource(p.type, p, p.text),
            time: {
              start: millis(p.time?.created ?? raw.time.created),
              ...(p.time?.completed ? { end: millis(p.time.completed) } : {}),
            },
          };
        return textPart
          ? textPart(
            shell,
            p.text,
            shell.kind === "reasoning" && shell.time.end !== undefined,
          )
          : { ...shell, text: p.text };
      }),
    ];
    if (raw.time.completed != null) {
      parts.push({
        kind: "step",
        id: `${raw.id}:finish`,
        phase: "finish",
        source: nativeSource("assistant", raw),
        ...(reported(raw.cost) !== null ? { cost: raw.cost } : {}),
        ...(completeTokens(raw.tokens)
          ? { tokens: completeTokens(raw.tokens) }
          : {}),
      });
    }
    if (raw.retry) {
      parts.push({
        kind: "external",
        id: `${raw.id}:retry`,
        name: "opencode-v2/active-retry",
        runAttempt: retryAttempt(raw.retry),
        source: nativeSource("active-retry", raw.retry),
        activity: retryActivity(raw.retry, true),
      });
    }
    const interrupted = /abort|interrupt/i.test(
      text(record(raw.error).type) ?? "",
    );
    if (interrupted) {
      parts.push({
        kind: "external",
        id: `${raw.id}:interrupted`,
        name: interruptionRecord,
        source: nativeSource("interrupted", raw.error),
        activity: {
          kindLabel: "Interruption",
          title: "Interrupted",
          layout: "boundary",
          category: "record",
          tone: "normal",
          body: errorText(raw.error),
          state: {
            key: "interrupted",
            label: "Interrupted",
            facts: { active: false, terminal: true },
          },
        },
      });
    }
    const outputs = raw.content.flatMap((p) =>
      "time" in p && p.time?.completed !== undefined
        ? [millis(p.time.completed)]
        : []
    );
    const lastRecordedOutput = outputs.length
      ? outputs.reduce((latest, time) => Math.max(latest, time), 0)
      : undefined;
    return {
      ...common,
      role: "assistant",
      ...(raw.time.completed === undefined &&
          (context.terminal === true || assistantSettled(raw))
        ? { terminal: true }
        : {}),
      source: nativeSource(
        "assistant",
        raw,
        raw.content.flatMap((p) => p.type === "text" ? [p.text] : []).join(
          "\n\n",
        ),
      ),
      agent: raw.agent,
      model: { provider: raw.model.providerID, model: raw.model.id },
      replyTo: text(record(raw.metadata).parentID) ?? context.nativeParent ??
        context.replyTo,
      cost: reported(raw.cost),
      tokens: tokens(raw.tokens),
      interrupted,
      error: raw.error
        ? {
          kind: text(record(raw.error).type) ?? "native",
          message: errorText(raw.error),
        }
        : undefined,
      time: {
        ...common.time,
        ...(raw.time.completed != null
          ? { completed: millis(raw.time.completed) }
          : {}),
        lastOutput: millis(
          raw.time.streamed ?? lastRecordedOutput ?? raw.time.created,
        ),
      },
      parts,
    };
  }
  if (raw.type === "user") {
    return {
      ...common,
      role: "user",
      agent: context.agent,
      model: context.model
        ? { provider: context.model.providerID, model: context.model.id }
        : undefined,
      variant: context.model?.variant,
      parts: [
        {
          kind: "text",
          id: partID(raw.id, "text", 0),
          text: raw.text,
          synthetic: false,
          source: nativeSource("text", { text: raw.text }, raw.text),
        },
        ...(raw.files ?? []).map((f, i): NativePart => ({
          kind: "file",
          id: `${raw.id}:file:${i}`,
          name: f.name ?? "file",
          mime: f.mime,
          source: nativeSource("file", f),
          url: f.mime.startsWith("image/")
            ? `data:${f.mime};base64,${f.data}`
            : undefined,
          ...(f.mime.startsWith("image/") && {
            picture: { messageID: raw.id, partID: fileImagePartID(i) },
          }),
          path: f.source.type === "uri" ? f.source.uri : undefined,
        })),
        ...(raw.agents ?? []).map((a, i): NativePart => ({
          kind: "agent",
          id: `${raw.id}:agent:${i}`,
          name: a.name,
          source: nativeSource("agent", a),
        })),
        ...(raw.skills ?? []).map((s, i): NativePart => ({
          kind: "external",
          id: `${raw.id}:skill:${i}`,
          name: "skill",
          data: s.name,
          source: nativeSource("skill", s),
        })),
      ],
    };
  }
  if (raw.type === "shell") {
    return {
      ...common,
      role: "context",
      parts: [
        activityPart(
          raw,
          userShellActivity(raw.status, raw.output?.output ?? "", {
            shellID: raw.shellID,
            command: raw.command,
            exit: raw.exit,
            size: raw.output?.size,
            truncated: raw.output?.truncated,
          }, "command"),
        ),
      ],
    };
  }
  if (raw.type === "compaction") {
    const failed = raw.status === "failed",
      running = raw.status === "running",
      error = failed ? record(raw.error) : {},
      outcome = error.type === "aborted"
        ? "cancelled"
        : error.type === "compaction.interrupted"
        ? "interrupted"
        : failed
        ? "failed"
        : running
        ? "running"
        : "completed",
      summary = failed ? errorText(raw.error) : raw.summary,
      title = running
        ? "Compacting context"
        : outcome === "cancelled"
        ? "Compaction cancelled"
        : outcome === "interrupted"
        ? "Compaction interrupted"
        : failed
        ? "Compaction failed"
        : record(Reflect.get(raw, "native")).messages
        ? "Context compacted by provider"
        : "Context compacted",
      t = !running ? record(Reflect.get(raw, "tokens")) : {},
      cache = record(t.cache),
      input = Number(t.input ?? 0) + Number(cache.read ?? 0) +
        Number(cache.write ?? 0),
      output = Number(t.output ?? 0) + Number(t.reasoning ?? 0);
    const part = activityPart(raw, {
      kindLabel: "Compaction",
      layout: "boundary",
      category: "compaction",
      title,
      tone: outcome === "failed" ? "error" : "normal",
      // A failure's cause stays on the row; cancellation and interruption
      // have no error card natively.
      detail: outcome === "failed" ? summary : undefined,
      tokenRange: outcome !== "failed" && input + output > 0
        ? { from: input, to: output }
        : undefined,
      state: {
        key: outcome,
        label: outcome,
        facts: { active: running, terminal: !running },
      },
      parameters: parameters({
        status: raw.status,
        reason: raw.reason,
        model: Reflect.get(raw, "model"),
        error: failed ? raw.error : undefined,
        cost: Reflect.get(raw, "cost"),
        tokens: Reflect.get(raw, "tokens"),
      }),
      ...(summary ? { body: summary } : {}),
    });
    // A summary is message content; lifecycle/error bookkeeping is not.
    if (!failed) {
      part.content = true;
      part.source = nativeSource("compaction", raw, raw.summary);
    }
    return {
      ...common,
      role: "context",
      parts: [part],
    };
  }
  if (
    raw.type === "agent-switched" || raw.type === "model-switched" ||
    raw.type === "location-switched"
  ) {
    const model = raw.type === "model-switched" ? raw.model : undefined,
      previous = raw.type === "model-switched" ? raw.previous : undefined,
      variantOnly = model && previous?.providerID === model.providerID &&
        previous?.id === model.id;
    const label = (ref: NonNullable<typeof model>) =>
      `${ref.providerID}/${ref.id}${ref.variant ? ` - ${ref.variant}` : ""}`;
    return {
      ...common,
      role: "context",
      parts: [activityPart(raw, {
        kindLabel: "Switch",
        layout: "boundary",
        category: "record",
        tone: "normal",
        title: raw.type === "agent-switched"
          ? `Switched agent to ${raw.agent}`
          : raw.type === "location-switched"
          ? `Moved to ${raw.location.directory}`
          : variantOnly
          ? `Switched variant to ${
            model.variant || "Default"
          } (${model.providerID}/${model.id})`
          : model
          ? previous
            ? `Switched from ${label(previous)} to ${label(model)}`
            : `Switched to ${label(model)}`
          : "Model selection changed",
        parameters: parameters({
          previous: raw.previous,
          ...(raw.type === "model-switched"
            ? { model: raw.model }
            : raw.type === "agent-switched"
            ? { agent: raw.agent }
            : {
              location: raw.location,
              projectID: raw.projectID,
              subpath: raw.subpath,
            }),
        }),
      })],
    };
  }
  if (raw.type === "idle") {
    return {
      ...common,
      role: "context",
      parts: [activityPart(raw, {
        kindLabel: "Execution",
        summary: { kind: "execution", noun: "run", plural: "runs" },
        ...(raw.outcome === "succeeded"
          ? { completion: { placement: "footer" as const } }
          : {}),
        title: `Execution ${raw.outcome}`,
        detail: raw.error ? errorText(raw.error) : undefined,
        layout: "row",
        category: "record",
        tone: raw.outcome === "failed" ? "error" : "normal",
        state: {
          key: raw.outcome,
          label: raw.outcome,
          facts: { active: false, terminal: true },
        },
        parameters: parameters({ outcome: raw.outcome }),
        ...(raw.error ? { body: errorText(raw.error) } : {}),
      })],
    };
  }
  if (raw.type === "system") {
    return {
      ...common,
      role: "context",
      ...(context.replyTo ? { replyTo: context.replyTo } : {}),
      parts: [activityPart(raw, {
        kindLabel: "System",
        summary: {
          kind: "system",
          noun: "system update",
          plural: "system updates",
        },
        title: "System",
        layout: "row",
        category: "system",
        tone: "normal",
        detail: raw.description?.trim() ||
          raw.text.split(/\r?\n/).find((line) => line.trim())?.trim(),
        body: raw.text,
      })],
    };
  }
  if (raw.type === "skill") {
    return {
      ...common,
      role: "context",
      parts: [activityPart(raw, {
        kindLabel: "Skill",
        summary: { kind: "skill", noun: "skill", plural: "skills" },
        title: `Skill ${raw.name}`,
        layout: "row",
        category: "record",
        tone: "normal",
        parameters: parameters({ skill: raw.skill, name: raw.name }),
        body: raw.text,
      })],
    };
  }
  if (raw.type === "synthetic") {
    const meta = record(raw.metadata), state = text(meta.state) ?? "unknown";
    if (meta.source === "subagent") {
      const agent = text(meta.agent),
        childID = text(meta.childID),
        sessionID = optionalSessionID(childID),
        child = sessionID ? { sessionID, label: "Open helper" } : undefined;
      const outcome = subagentOutcomeLabel(state);
      const result = subagentBody(raw.text, childID, state, raw.description);
      const body = result ?? raw.text;
      const failure = state === "error"
        ? helperFailure(
          record(meta.error).type === "provider.no-route"
            ? meta.error
            : result ?? meta.error,
          sessionID,
          raw.description,
          raw.id,
          agent,
        )
        : undefined;
      return {
        ...common,
        role: "context",
        parts: [{
          ...activityPart(raw, {
            kindLabel: "Subagent result",
            summary: {
              kind: failure ? "subagent-failure" : "subagent",
              noun: failure ? "helper failed" : "helper finished",
              plural: failure ? "helpers failed" : "helpers finished",
            },
            entity: agent
              ? {
                label: agent[0].toUpperCase() + agent.slice(1),
                sessionID,
              }
              : undefined,
            title: agent ? outcome : `Subagent ${outcome}`,
            layout: "row",
            category: "delegation",
            tone: state === "error" ? "error" : "normal",
            detail: raw.description,
            state: resultState(state),
            child,
            icon: state === "error"
              ? { name: "warning", label: "Failed" }
              : undefined,
            parameters: [
              {
                key: "agent",
                label: "Agent",
                value: agent ?? "Unknown",
                entity: agent ? { label: agent, sessionID } : undefined,
              },
              { key: "state", label: "State", value: state },
              {
                key: "description",
                label: "Description",
                value: raw.description ?? "",
              },
              {
                key: "sessionID",
                label: "Session ID",
                value: childID ?? "Unknown",
                ...(child ? { child: { ...child, label: childID! } } : {}),
              },
            ],
            body: failure?.facts?.helperStart ? undefined : body,
          }),
          ...(failure ? { failure } : {}),
        }],
      };
    }
    if (meta.source === "shell") {
      if (isUserShellSynthetic(meta)) {
        const command = userShellSyntheticCommand(
          raw.description,
          raw.text,
          text(meta.shellID),
          state,
        );
        return {
          ...common,
          role: "context",
          parts: [
            activityPart(
              raw,
              userShellActivity(state, raw.text, {
                ...meta,
                ...(command !== undefined ? { command } : {}),
              }, "synthetic"),
            ),
          ],
        };
      }
      return {
        ...common,
        role: "context",
        parts: [
          activityPart(
            raw,
            shellActivity(state, raw.text, {
              ...meta,
              command: raw.description,
            }),
          ),
        ],
      };
    }
    const outgoing = isOutgoingSynthetic(raw.description, meta);
    return {
      ...common,
      role: "context",
      parts: [activityPart(raw, {
        kindLabel: "Context",
        summary: {
          kind: "context",
          noun: "context record",
          plural: "context records",
        },
        title: raw.description?.trim() || "Context sent to model",
        layout: "row",
        category: outgoing ? "outgoing" : "record",
        ...(outgoing ? { direction: "outgoing" as const } : {}),
        tone: meta.error ? "error" : "normal",
        body: raw.text,
        parameters: parameters(meta),
      })],
    };
  }
  // Future native tags stay visible through the same plugin-owned fallback.
  return {
    ...common,
    role: "context",
    parts: [activityPart(raw, {
      kindLabel: text(record(raw).type) ?? "Native record",
      summary: {
        kind: text(record(raw).type) ?? "native",
        noun: "record",
        plural: "records",
      },
      title: text(record(raw).type) ?? "Native record",
      layout: "row",
      category: "record",
      tone: "normal",
      parameters: parameters({ type: record(raw).type }),
    })],
  };
}

function activityPart(
  raw: NativeMessage,
  activity: Activity,
): ExternalPart {
  return {
    kind: "external",
    id: `${raw.id}:record`,
    name: `opencode-v2/${raw.type}`,
    source: nativeSource(raw.type, raw, "text" in raw ? raw.text : undefined),
    // Native text is the record's message content; other kinds are bookkeeping.
    ...("text" in raw && typeof raw.text === "string" ? { content: true } : {}),
    activity,
  };
}
/** Inbox admission is not a prompt anchor for contextual payloads. Classification
 * is still mapMessage; queue presentation adds only the native admission facts. */
export function isActionableInboxType(type: string): boolean {
  return type === "user" || type === "compaction" || type === "move";
}

export function applyInboxDeliveryChange(
  item: Record<string, unknown>,
  delivery: "queue" | "steer",
): Record<string, unknown> {
  return { ...item, delivery };
}

export function inboxMessage(
  id: string,
  item: Record<string, unknown>,
  created: number,
  sessionID: string,
  context: MessageContext,
): Message {
  return referenceSources(
    deriveInboxMessage(id, item, created, sessionID, context),
    (path) => sourceRef({ origin: "inbox", id, path }),
  );
}
export function deriveInboxMessage(
  id: string,
  item: Record<string, unknown>,
  created: number,
  sessionID: string,
  context: MessageContext,
): Message {
  const payload = record(item.payload), type = text(item.type) ?? "inbox";
  const raw = {
    ...payload,
    id,
    type: type === "move" ? "location-switched" : type,
    ...(type === "compaction"
      ? { status: "running", reason: "manual", summary: "" }
      : {}),
    time: { created },
  } as NativeMessage;
  const message = mapMessage(raw, sessionID, context);
  if (
    isActionableInboxType(type) &&
    (message.role === "user" || message.role === "context") &&
    (item.delivery === "queue" || item.delivery === "steer")
  ) {
    message.inbox = { delivery: item.delivery };
  }
  message.source = nativeSource(
    "inbox",
    { ...item, id, sessionID: ids.decode(sessionID), time: { created } },
    text(payload.text),
  );
  message.parts = message.parts.map((part) => {
    if (part.kind !== "external" || !part.activity) return part;
    return {
      ...part,
      ...(type === "compaction" ? { content: undefined } : {}),
      activity: {
        ...part.activity,
        ...(type === "compaction"
          ? { title: "Session compaction queued" }
          : {}),
        ...(type === "move"
          ? {
            title: `Move to ${
              text(record(payload.location).directory) ?? "location"
            }`,
          }
          : {}),
        state: {
          key: "queued",
          label: item.delivery === "steer" ? "Steered" : "Queued",
          facts: { active: false, terminal: false },
        },
        parameters: [
          ...part.activity.parameters ?? [],
          ...parameters({ delivery: item.delivery }),
        ],
      },
    };
  });
  return message;
}
function parameters(value: Record<string, unknown>): ActivityParameter[] {
  return Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).flatMap((
    [key, value],
  ) =>
    value === undefined ? [] : [{
      key,
      label: key,
      value: typeof value === "string" ? value : JSON.stringify(value),
    }]
  );
}
function retryAttempt(retry: Record<string, unknown>) {
  return typeof retry.attempt === "number" &&
      Number.isSafeInteger(retry.attempt) &&
      retry.attempt > 1
    ? { number: retry.attempt - 1, cause: errorText(retry.error) }
    : true as const;
}

function retryActivity(
  retry: Record<string, unknown>,
  active: boolean,
): Activity {
  return {
    kindLabel: "Retry",
    title: `${
      active ? "Retrying" : "Retry scheduled"
    } - attempt ${retry.attempt}`,
    detail: errorText(retry.error),
    layout: "row",
    category: "record",
    tone: "error",
    state: {
      key: active ? "retrying" : "scheduled",
      label: active ? "Retrying" : "Scheduled",
      facts: { active, terminal: !active },
    },
    parameters: parameters({
      attempt: retry.attempt,
      at: retry.at,
      error: retry.error,
    }),
    body: errorText(retry.error),
  };
}
/** Events native does not retain as messages are owned and stored by this plugin. */
export function lifecycleRecord(
  event: V2Event,
  sessionID: string,
  turnID?: string,
): Message {
  const id = `record:${event.id}`,
    retry = event.type === "session.retry.scheduled",
    source = nativeSource(event.type, event);
  return {
    id,
    sessionID,
    role: "context",
    time: { created: event.created ?? Date.now() },
    ...(retry && turnID && Number.isSafeInteger(event.data.attempt)
      ? {
        runStatus: {
          turnID,
          at: event.created ?? Date.now(),
          state: "retrying",
          attempt: Number(event.data.attempt),
          cause: errorText(event.data.error),
        },
      }
      : {}),
    source,
    parts: [{
      kind: "external",
      id: `${id}:record`,
      name: retry ? "opencode-v2/retry" : `opencode-v2/${event.type}`,
      ...(retry ? { runAttempt: retryAttempt(event.data) } : {}),
      source,
      activity: retry ? retryActivity(event.data, false) : {
        kindLabel: event.type,
        summary: { kind: event.type, noun: "record", plural: "records" },
        title: event.type,
        layout: "row",
        category: "record",
        tone: "normal",
        parameters: parameters({ event: event.type }),
      },
    }],
  };
}
export function subagentOutcomeLabel(state: string): string {
  return state === "running"
    ? "update"
    : state === "error"
    ? "failed"
    : state === "cancelled"
    ? "cancelled"
    : "finished";
}

function resultState(key: string): ActivityState {
  const terminal = [
    "completed",
    "idle",
    "done",
    "finished",
    "stopped",
    "error",
    "cancelled",
    "exited",
    "killed",
    "timeout",
  ].includes(key);
  return {
    key,
    label: key,
    facts: {
      active: key === "running" ? true : terminal ? false : null,
      terminal: key === "running" ? false : terminal ? true : null,
    },
  };
}
const USER_SHELL_PREFIX =
  "The following shell command was executed by the user:\n";

/** User-initiated `!` shell synthetics have no background job ID; model
 * background shell jobs carry `jobID` and belong on the assistant side. */
export function isUserShellSynthetic(meta: Record<string, unknown>): boolean {
  return meta.source === "shell" && meta.jobID === undefined;
}

/** Extract the user-run command from a user shell synthetic record when native
 * omits `description` and encodes `command="..."` on the envelope header. */
export function userShellSyntheticCommand(
  description: string | undefined,
  body: string,
  shellID?: string,
  state?: string,
): string | undefined {
  const direct = description?.trim();
  if (direct) return direct;
  const rest = body.startsWith(USER_SHELL_PREFIX)
    ? body.slice(USER_SHELL_PREFIX.length)
    : body;
  if (shellID && state) {
    const prefix =
      `<background-result kind="shell" id="${shellID}" state="${state}" command="`;
    if (rest.startsWith(prefix)) {
      const end = rest.indexOf('">\n', prefix.length);
      if (end !== -1) {
        const command = rest.slice(prefix.length, end).trim();
        if (command) return command;
      }
    }
  }
  return undefined;
}

/** Undescribed synthetic context (continuations, migrated user expansions) and
 * user-driven goal kickoffs are outgoing; described native notices and
 * background jobs stay incoming records. */
export function isOutgoingSynthetic(
  description: string | undefined,
  meta: Record<string, unknown>,
): boolean {
  if (meta.jobID !== undefined) return false;
  if (meta.source === "goal") return true;
  return !description?.trim();
}

/** Outgoing user-initiated `!` shell activity (distinct from model shell jobs). */
export function userShellActivity(
  state: string,
  output: string,
  facts: Record<string, unknown>,
  origin: "command" | "synthetic",
): Activity {
  const cause = shellFailure({ ...facts, status: state }) ??
      (state === "error" ? "Shell failed" : undefined),
    failed = !!cause;
  const rawCommand = text(facts.command)?.trim();
  const detail = rawCommand
    ? rawCommand.startsWith("!") ? rawCommand : `! ${rawCommand}`
    : undefined;
  const baseTitle = origin === "command"
    ? "You ran shell"
    : "Sent to model (shell)";
  return {
    kindLabel: origin === "command" ? "User shell" : "Shell sent to model",
    summary: origin === "command"
      ? { kind: "shell", noun: "shell command", plural: "shell commands" }
      : { kind: "shell", noun: "shell result", plural: "shell results" },
    work: { kind: "shell" },
    title: cause ? `${baseTitle}: ${cause}` : baseTitle,
    detail,
    layout: "row",
    direction: "outgoing",
    category: "outgoing",
    tone: failed ? "error" : "normal",
    state: resultState(state),
    parameters: parameters({ state, ...facts }),
    body: output,
  };
}

function shellActivity(
  state: string,
  output: string,
  facts: Record<string, unknown>,
): Activity {
  const cause = shellFailure({ ...facts, status: state }) ??
      (state === "error" ? "Shell failed" : undefined),
    failed = !!cause;
  return {
    kindLabel: "Shell result",
    summary: { kind: "shell", noun: "shell", plural: "shells" },
    work: { kind: "shell" },
    title: cause ? `Shell: ${cause}` : "Shell",
    detail: text(facts.command),
    layout: "row",
    category: "record",
    tone: failed ? "error" : "normal",
    state: resultState(state),
    parameters: parameters({ state, ...facts }),
    body: output,
  };
}
/** Extract unique non-empty granted/requested target strings from a native request. */
export function requestPatterns(
  request: Record<string, unknown> | undefined,
): string[] {
  const collect = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const unique: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed && !unique.includes(trimmed)) unique.push(trimmed);
    }
    return unique;
  };
  const patterns = collect(request?.patterns);
  return patterns.length ? patterns : collect(request?.resources);
}

/** Ephemeral request outcomes are distinct from their associated tool result. */
export function requestOutcome(
  event: V2Event,
  sessionID: string,
  requestID: string,
  request: Record<string, unknown> | undefined,
  replyTo?: string,
): Message {
  const cancelled = event.type === "form.cancelled",
    permission = event.type === "permission.replied",
    state = cancelled
      ? "cancelled"
      : permission
      ? text(event.data.reply) ?? "settled"
      : "answered",
    actor = text(event.data.actor) ?? text(event.metadata?.actor),
    patterns = requestPatterns(request),
    source = nativeSource("request-outcome", { event, request }),
    detail = text(request?.title) ?? text(request?.action),
    kindLabel = permission
      ? "Permission"
      : record(request?.metadata).kind === "question"
      ? "Question"
      : "Form";
  return {
    id: `request:${requestID}`,
    sessionID,
    role: "context",
    ...(permission && replyTo ? { replyTo } : {}),
    time: { created: event.created ?? Date.now() },
    source,
    parts: [{
      kind: "external",
      id: `request:${requestID}:outcome`,
      name: "opencode-v2/request-outcome",
      source,
      activity: {
        kindLabel,
        summary: {
          kind: permission ? "permission" : kindLabel.toLowerCase(),
          noun: kindLabel.toLowerCase(),
          plural: kindLabel.toLowerCase() + "s",
        },
        title: `${kindLabel} ${state}`,
        detail,
        layout: "row",
        category: "record",
        tone: "normal",
        state: {
          key: state,
          label: state,
          facts: { active: false, terminal: true },
        },
        parameters: parameters({
          requestID,
          outcome: state,
          ...(actor ? { actor } : {}),
          ...(patterns.length ? { patterns: patterns.join(", ") } : {}),
          ...("answer" in event.data ? { answer: event.data.answer } : {}),
        }),
      },
    }],
  };
}
