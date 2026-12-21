// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type {
  MessageFact,
  NativeSourceFact,
  PartFact,
  ToolCallFact,
} from "@otk/contract";
import { NativeError as HarnessError } from "./native-failures.ts";
import { createHash } from "node:crypto";
import type { Info, RawPart } from "./types.ts";
import { preview } from "./previews.ts";
import type { NativeMessage } from "./messages.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { taskEnvelope } from "./tool-results.ts";
import { helperFailure } from "./request-failure.ts";

export type NativeContextRecord = MessageFact & {
  role: "context";
  sessionID: string;
};
export type NativeExternalPart = PartFact & { kind: "external" };

/** Native content evidence, not a header's declared user role, establishes a prompt. */
const promptTypes = ["text", "file", "agent"] as const;
export function isPromptPart(
  part: Pick<RawPart, "type" | "synthetic">,
): boolean {
  return promptTypes.some((type) => part.type === type) &&
    (part.type !== "text" || part.synthetic !== true);
}
export function isPrompt(info: Info, parts: readonly RawPart[]): boolean {
  return info.role === "user" && parts.some(isPromptPart);
}
/** Scalar-only SQL equivalent of isPromptPart, shared by native metadata readers.
 * The unary `+` keeps the session check out of index selection, so each probe
 * searches one message's parts rather than every part of the session. */
export function promptEvidenceSQL(message = "m"): string {
  const types = promptTypes.map((type) => `'${type}'`).join(",");
  return `EXISTS (SELECT 1 FROM part prompt_part WHERE prompt_part.message_id=${message}.id AND +prompt_part.session_id=${message}.session_id AND json_valid(prompt_part.data) AND json_extract(prompt_part.data,'$.type') IN (${types}) AND (json_extract(prompt_part.data,'$.type')!='text' OR coalesce(json_extract(prompt_part.data,'$.synthetic'),0)!=1))`;
}
/** V1 owns its source reference format: the derivation origin and location. */
export interface V1SourceRef {
  origin: "message" | "record";
  id: string;
  path: string;
}
export function sourceRef(value: V1SourceRef): string {
  return "v1:" + btoa(JSON.stringify([value.origin, value.id, value.path]))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export function parseSourceRef(ref: string): V1SourceRef {
  try {
    if (!ref.startsWith("v1:")) throw new Error();
    const [origin, id, path] = parseJson<
      [V1SourceRef["origin"], string, string]
    >(
      atob(ref.slice(3).replaceAll("-", "+").replaceAll("_", "/")),
    );
    if (
      !["message", "record"].includes(origin) || typeof id !== "string" ||
      !id || typeof path !== "string"
    ) throw new Error();
    return { origin, id, path };
  } catch {
    throw new TypeError("Invalid V1 source reference");
  }
}
const sourceFailures = {
  reference: [
    "This source reference is no longer valid",
    "Reload the conversation, then open Source again",
  ],
  record: [
    "The retained record no longer exists",
    "This record's source is no longer available",
  ],
  message: [
    "The native message for this record no longer exists",
    "This record's source is no longer available",
  ],
  item: [
    "The native message no longer contains this record",
    "This record's source is no longer available",
  ],
  unreachable: ["opencode is not reachable", "Retry"],
  read: ["opencode could not return the native message", "Retry"],
} as const;
/** V1 says why a Source read failed, in words a person can act on. */
export function sourceFailure(kind: keyof typeof sourceFailures): HarnessError {
  const [reason, recovery] = sourceFailures[kind];
  return new HarnessError(`source.${kind}`, reason, { reason, recovery });
}
/** A loaded copy of a retained record; the retained value keeps its source. */
export function recordReference<T extends NativeContextRecord>(message: T): T {
  return referenceSources(
    structuredClone(message),
    (path) => sourceRef({ origin: "record", id: message.id, path }),
  );
}

type SourceHolder = { source?: NativeSourceFact };

function* toolSources(call: ToolCallFact, path: string): Generator<{
  path: string;
  owner: SourceHolder;
}> {
  yield { path, owner: call };
  for (const child of call.children ?? []) {
    yield* toolSources(child, `${path}/${child.callID}`);
  }
}

function* partSources(part: PartFact) {
  const path = `p:${part.id}`;
  yield { path, owner: part, part };
  if (part.call) yield* toolSources(part.call, `${path}/c`);
}

function* sources(value: MessageFact | PartFact): Generator<{
  path: string;
  owner: SourceHolder;
  part?: PartFact;
}> {
  if ("role" in value) {
    yield { path: "", owner: value };
    for (const part of value.parts) yield* partSources(part);
  } else yield* partSources(value);
}

/** The source locator remains stable for already published references. */
export function referenceSources<T extends MessageFact | PartFact>(
  value: T,
  ref: (path: string) => string,
): T {
  for (const { path, owner, part } of sources(value)) {
    const source = owner.source;
    if (!source) continue;
    if (source.ref === undefined) {
      owner.source = {
        kind: source.kind,
        ref: ref(path),
        ...(source.revision === undefined ? {} : { revision: source.revision }),
        ...(part?.kind === "external" && part.content &&
            source.payload !== undefined
          ? { payload: source.payload }
          : {}),
      };
    }
    if (part?.kind === "external") delete part.data;
  }
  return value;
}

/** Existing version-one rows held wire parts and rendered event paragraphs. */
export function retainedMessage(
  message: NativeContextRecord,
): NativeContextRecord {
  const status = message.runStatus as
    | (Omit<NonNullable<MessageFact["runStatus"]>, "failure"> & {
      failure?: PartFact["publicFailure"];
    })
    | undefined;
  if (status?.failure) {
    const { failure, ...runStatus } = status;
    message.runStatus = runStatus;
    message.runFailure = failure;
  }
  for (const part of message.parts) {
    if (part.kind !== "external") continue;
    if (part.failure) {
      part.publicFailure = part.failure as unknown as PartFact["publicFailure"];
      delete part.failure;
    }
    const activity = part.activity;
    if (!activity || !Array.isArray(activity.body)) continue;
    delete activity.body;
    if (!part.source?.payload) continue;
    try {
      const { data } = parseJson<{
        data?: { message?: unknown; action?: Record<string, unknown> };
      }>(part.source.payload);
      activity.body = eventBody(data?.message, data?.action?.message);
      const links = eventLinks(data?.action);
      if (links) activity.bodyLinks = links;
    } catch { /* A retained row still carries its exact Source. */ }
  }
  return message;
}

export function sourceAt(value: MessageFact | PartFact, path: string) {
  for (const entry of sources(value)) {
    const source = entry.owner.source;
    if (entry.path !== path || source?.preview === undefined) continue;
    return {
      kind: source.kind,
      preview: source.preview,
      bytes: source.bytes ?? new TextEncoder().encode(source.preview).length,
      truncated: !!source.truncated,
    };
  }
}

function eventBody(message: unknown, action: unknown): string {
  return [message, action].filter(function text(value) {
    return typeof value === "string" && value !== "";
  }).join("\n\n");
}

function eventLinks(action?: Record<string, unknown>) {
  return typeof action?.link === "string"
    ? [{
      href: action.link,
      label: typeof action.label === "string" ? action.label : action.link,
    }]
    : undefined;
}
export function nativeSource(
  kind: string,
  raw: unknown,
  payload?: string,
): NativeSourceFact {
  const value = preview(raw);
  const text = typeof raw === "string" ? raw : JSON.stringify(raw) ?? "";
  return {
    kind: `opencode-v1/${kind}`,
    revision: createHash("sha256").update(text).digest("hex"),
    preview: value.text,
    bytes: new TextEncoder().encode(text).length,
    truncated: value.truncated,
    payload: payload ?? text,
  };
}
export function recordPart(part: RawPart): NativeExternalPart {
  const source = nativeSource(
    part.type,
    part,
    part.type === "text" || part.type === "reasoning" ? part.text : undefined,
  );
  const common = {
    kind: "external" as const,
    id: part.id,
    name: `opencode-v1/${part.type}`,
    ...(part.type === "retry"
      ? {
        runAttempt: retryAttempt(
          part.attempt,
          nativeError(Reflect.get(part, "error")),
        ),
      }
      : {}),
    data: source.preview,
    source,
    // Native text is the record's message content; other kinds are bookkeeping.
    ...(part.type === "text" || part.type === "reasoning"
      ? { content: true }
      : {}),
  };
  const parameters = Object.entries(part).filter(([key]) =>
    !["id", "sessionID", "messageID", "type", "text"].includes(key)
  ).map(([key, value]) => ({
    key,
    label: key,
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
  const activity: NonNullable<PartFact["activity"]> = {
    kindLabel: part.type,
    summary: { kind: part.type, noun: "record", plural: "records" },
    layout: "row",
    category: "record",
    tone: "normal",
    title: part.type,
    parameters,
  };
  switch (part.type) {
    case "text":
      {
        const task = part.synthetic ? taskEnvelope(part.text ?? "") : undefined;
        if (task) {
          const failed = task.state === "error";
          const description = helperResultDescription(task.summary);
          const failure = failed
            ? helperFailure(
              task.text,
              ids.encode(task.sessionID),
              description,
              part.id,
            )
            : undefined;
          return {
            ...common,
            ...(failure ? { publicFailure: failure } : {}),
            activity: {
              ...activity,
              category: "delegation",
              summary: {
                kind: failed ? "subagent-failure" : "subagent",
                noun: failed ? "helper failed" : "helper finished",
                plural: failed ? "helpers failed" : "helpers finished",
              },
              title: failed
                ? "Helper failed"
                : task.state === "running"
                ? "Helper running"
                : "Helper finished",
              detail: description,
              tone: failed ? "error" : "normal",
              child: {
                sessionID: ids.encode(task.sessionID),
                label: "Open helper",
              },
              state: {
                key: task.state,
                label: task.state,
                facts: {
                  active: task.state === "running",
                  terminal: task.state !== "running",
                },
              },
              body: failure?.facts?.helperStart ? undefined : task.text,
            },
          };
        }
      }
      return {
        ...common,
        activity: {
          ...activity,
          title: "Outgoing context",
          direction: "outgoing",
          category: "outgoing",
          body: part.text ?? "",
        },
      };
    case "snapshot":
      activity.title = "Snapshot";
      activity.detail = part.snapshot;
      activity.category = "snapshots";
      activity.fold = true;
      activity.summary = {
        kind: "snapshot",
        noun: "snapshot",
        plural: "snapshots",
      };
      break;
    case "patch":
      activity.title = "Changed files";
      activity.detail = part.files?.join(", ");
      break;
    case "retry":
      activity.title = `Retry ${part.attempt ?? ""}`.trim();
      activity.tone = "error";
      activity.detail = nativeError(Reflect.get(part, "error"));
      activity.body = activity.detail ?? "";
      break;
    case "subtask":
      activity.title = "Delegate";
      activity.detail = part.description;
      activity.category = "delegation";
      activity.body = part.prompt ?? "";
      break;
    case "compaction":
      activity.title = "Compacting context";
      activity.layout = "boundary";
      activity.category = "compaction";
      activity.boundary = { key: part.messageID };
      break;
    case "step-start":
      activity.title = "Step started";
      activity.category = "stepMarkers";
      activity.fold = true;
      activity.summary = {
        kind: "step-marker",
        noun: "step marker",
        plural: "step markers",
      };
      break;
    case "step-finish":
      activity.title = "Step finished";
      activity.detail = part.reason;
      activity.category = "stepMarkers";
      activity.fold = true;
      activity.summary = {
        kind: "step-marker",
        noun: "step marker",
        plural: "step markers",
      };
      break;
  }
  return { ...common, activity };
}

/** Strip the native envelope's redundant heading, not the entered title. */
export function helperResultDescription(summary?: string): string | undefined {
  if (
    summary === "Background task started" ||
    summary === "Background task updated"
  ) {
    return undefined;
  }
  return summary?.replace(/^Background task (?:completed|failed): /, "");
}

export function nativeError(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return;
  const message = Reflect.get(value, "message");
  if (typeof message === "string") return message;
  return nativeError(Reflect.get(value, "data"));
}

/** Request copy is V1-owned and accepts both raw asks and normalized inventories. */
function requestSummary(
  permission: boolean,
  request?: Record<string, unknown>,
): string {
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value : undefined;
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (!permission) {
    const questions = Array.isArray(request?.questions)
      ? request.questions
      : [request];
    const summaries = questions.map((value) => {
      const question = object(value);
      return [
        ...new Set(
          [text(question.header), text(question.question)].filter(Boolean),
        ),
      ].join(": ");
    }).filter(Boolean);
    return summaries.join("; ") || "Question";
  }
  const metadata = object(request?.metadata), detail = object(request?.detail);
  const tool = text(request?.permission) ?? text(request?.kind) ??
    text(request?.title);
  const patterns = Array.isArray(request?.patterns)
    ? request.patterns.map(text).filter(Boolean).join(", ")
    : undefined;
  const target = text(metadata.command) ?? text(detail.command) ??
    text(metadata.path) ?? text(metadata.filePath) ?? text(patterns) ??
    text(detail.summary);
  return target
    ? tool ? `${tool}: ${target}` : target
    : tool ?? "Permission request";
}

/** V1 event records remain plugin-owned, including outcome keys and copy. */
function retryAttempt(
  number: unknown,
  cause: unknown,
): PartFact["runAttempt"] {
  return typeof number === "number" && Number.isSafeInteger(number) &&
      number > 0 &&
      typeof cause === "string"
    ? { number, cause }
    : true;
}

export function eventRecord(
  sessionID: string,
  id: string,
  created: number,
  type: string,
  data: Record<string, unknown>,
  request?: Record<string, unknown>,
  turnID?: string,
): NativeContextRecord {
  const permission = type.startsWith("permission.");
  const retry = type === "session.retry";
  const rejected = type === "question.rejected" || data.reply === "reject";
  const title = retry
    ? `Retry ${String(data.attempt ?? "")}`.trim()
    : permission
    ? rejected ? "Permission rejected" : "Permission answered"
    : rejected
    ? "Question cancelled"
    : "Question answered";
  const action = data.action && typeof data.action === "object"
    ? data.action as Record<string, unknown>
    : undefined;
  const body = eventBody(data.message, action?.message);
  const parameters = Object.entries(data).filter(([key]) => key !== "sessionID")
    .map(([key, value]) => ({
      key,
      label: key,
      value: typeof value === "string" ? value : JSON.stringify(value),
    }));
  const source = nativeSource(type, { data, request });
  const bodyLinks = eventLinks(action);
  return {
    id,
    sessionID: ids.encode(sessionID),
    role: "context",
    time: { created },
    ...(retry && turnID &&
        Number.isSafeInteger(data.attempt) && typeof data.message === "string"
      ? {
        runStatus: {
          turnID,
          at: created,
          state: "retrying",
          // Native V1 reports retry number, not the total attempt ordinal.
          attempt: Number(data.attempt) + 1,
          cause: data.message,
        },
      }
      : {}),
    source,
    parts: [{
      kind: "external",
      id: `${id}:record`,
      name: `opencode-v1/${type}`,
      ...(retry
        ? { runAttempt: retryAttempt(data.attempt, data.message) }
        : {}),
      source,
      activity: {
        kindLabel: retry ? "retry" : permission ? "permission" : "question",
        summary: {
          kind: retry ? "retry" : permission ? "permission" : "question",
          noun: retry ? "retry" : permission ? "permission" : "question",
          plural: retry ? "retries" : permission ? "permissions" : "questions",
        },
        category: "record",
        layout: "row",
        title,
        detail: retry
          ? body.split("\n")[0]
          : requestSummary(permission, request),
        tone: retry || rejected ? "error" : "normal",
        parameters,
        state: {
          key: retry ? "retry" : rejected ? "rejected" : "answered",
          label: title,
          facts: { active: false, terminal: true },
        },
        body,
        ...(bodyLinks && { bodyLinks }),
      },
    }],
  };
}

/** Bounded native assembly for non-stream records. Text/reasoning streams stay
 * with StreamBuffers. Losing a seed requests the existing recovery owner. */
export class RecordProjection {
  #records = new Map<
    string,
    { session: string; info?: Info; parts: Map<string, RawPart>; bytes: number }
  >();
  #bytes = 0;
  constructor(readonly policy: { replayops: number; replaybytes: number }) {}
  #key(session: string, message: string): string {
    return JSON.stringify([session, message]);
  }
  #store(
    session: string,
    message: string,
    info?: Info,
    part?: RawPart,
    replace?: RawPart[],
  ): NativeMessage | undefined {
    const key = this.#key(session, message);
    const old = this.#records.get(key);
    const parts = replace
      ? new Map(replace.map((p) => [p.id, p]))
      : new Map(old?.parts);
    if (part) parts.set(part.id, structuredClone(part));
    const header = info ?? old?.info;
    const value = header
      ? { info: header, parts: [...parts.values()] }
      : undefined;
    const bytes =
      new TextEncoder().encode(JSON.stringify([header, [...parts.values()]]))
        .length;
    if (old) {
      this.#bytes -= old.bytes;
      this.#records.delete(key);
    }
    if (bytes <= this.policy.replaybytes) {
      this.#records.set(key, { session, info: header, parts, bytes });
      this.#bytes += bytes;
      while (
        this.#records.size > this.policy.replayops ||
        this.#bytes > this.policy.replaybytes
      ) {
        const [first, record] = this.#records.entries().next().value!;
        this.#records.delete(first);
        this.#bytes -= record.bytes;
      }
    }
    return value;
  }
  header(info: Info): NativeMessage {
    return this.#store(info.sessionID, info.id, info)!;
  }
  seed(value: NativeMessage): void {
    this.#store(
      value.info.sessionID,
      value.info.id,
      value.info,
      undefined,
      value.parts.filter((part) => this.owns(value.info, part)),
    );
  }
  owns(info: Info | undefined, part: RawPart): boolean {
    return info?.role === "user" || info?.summary === true ||
      part.synthetic === true ||
      (part.type === "text" && part.time === undefined) ||
      (part.type !== "text" && part.type !== "reasoning");
  }
  part(raw: RawPart): NativeMessage | undefined {
    const info = this.#records.get(this.#key(raw.sessionID, raw.messageID))
      ?.info;
    if (!this.owns(info, raw)) return;
    return this.#store(raw.sessionID, raw.messageID, undefined, raw);
  }
  delta(
    session: string,
    message: string,
    id: string,
    field: string,
    delta: string,
  ): { message: NativeMessage; part: RawPart } | undefined {
    const raw = this.#records.get(this.#key(session, message))?.parts.get(id);
    if (
      !raw || !Object.hasOwn(raw, field) ||
      typeof Reflect.get(raw, field) !== "string"
    ) return;
    const part = { ...raw, [field]: String(Reflect.get(raw, field)) + delta };
    const updated = this.#store(session, message, undefined, part);
    // The coherent result owns its header/parts even if retention evicts it.
    // Without a header, the caller must use the existing recovery owner.
    return updated ? { message: updated, part } : undefined;
  }
  get(session: string, message: string): NativeMessage | undefined {
    const row = this.#records.get(this.#key(session, message));
    return row?.info
      ? { info: row.info, parts: [...row.parts.values()] }
      : undefined;
  }
  remove(
    session: string,
    message: string,
    part?: string,
  ): NativeMessage | undefined {
    const key = this.#key(session, message), row = this.#records.get(key);
    if (!row) return;
    if (part !== undefined) {
      const parts = [...row.parts.values()].filter((p) => p.id !== part);
      return this.#store(session, message, undefined, undefined, parts);
    }
    this.#bytes -= row.bytes;
    this.#records.delete(key);
  }
  release(session?: string, cutoff?: string): void {
    for (const [key, row] of this.#records) {
      if (
        (session === undefined || row.session === session) &&
        (cutoff === undefined ||
          (row.info?.id ?? parseJson<[string, string]>(key)[1]) >= cutoff)
      ) {
        this.#bytes -= row.bytes;
        this.#records.delete(key);
      }
    }
  }
}
