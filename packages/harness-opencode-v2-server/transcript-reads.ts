// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type NativeTurnTiming,
  TurnTimingAccumulator,
  type TurnTimingEvidence,
} from "./native-turn-timing.ts";
import {
  type NativeTranscriptSource,
  withNativeTranscriptDb,
} from "./native-transcript-position.ts";
import {
  attachNativeUsageTools,
  collectNativeUsageCalls,
} from "./native-usage.ts";
import { type QuestionStep, questionTurnBoundaries } from "./question-turns.ts";
import type { DigestImageFact } from "./digest-images.ts";
import type { DatabaseSync } from "node:sqlite";
import { nativeImageFacts, sqlImageFacts } from "./task-images.ts";
import type {
  ReplyRangeFact,
  SelectionFact,
  UsageCallFact,
} from "@otk/contract";
import {
  type HelperProgress,
  type HelperSummary,
  knownDerived,
} from "./native-derived.ts";
import {
  type MessageContext,
  millis,
  partID,
  record,
  reported,
  text,
  tokens,
} from "./map.ts";
import {
  interpretTool,
  toolProgress,
  toolScalarSQL,
} from "./tool-interpretation.ts";
import {
  type MessageReadPurpose,
  type Messages,
  type NativeMessage,
  type NativeSession,
  SCAN_ROWS,
} from "./messages.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { timingEvidence } from "./turn-timing.ts";
import { mapMessage } from "./classify.ts";
import {
  isSyntheticTurnAnchorSource,
  isTurnAnchorMessage,
  syntheticSourceFromMetadata,
  turnAnchorSQL,
  type TurnAnchorSyntheticSource,
} from "./turn-anchor.ts";
import { MESSAGE_PAGE_SIZE } from "./native-page-order.ts";

/** Safe upper bound on rows returned atomically for the newest prompted turn. */
export const MAX_NEWEST_TURN_ROWS = 100;

/** Whether an initial newest-page slice needs expansion to include the full
 * newest prompted turn (no `user` row yet, and at least one assistant or
 * turn-anchor synthetic step is present in the tail). */
export function shouldExpandNewestTurnPage(
  items: readonly Pick<ScalarMessage, "type" | "syntheticSource">[],
): boolean {
  if (items.some((row) => row.type === "user")) return false;
  return items.some((row) =>
    row.type === "assistant" ||
    (row.type === "synthetic" && row.syntheticSource !== undefined)
  );
}

/** Resolve how many trailing rows to return atomically on a newest-page read
 * (`before === undefined && !snapshot`) so the full newest prompted turn—back
 * to its prompting `user` row across any mid-turn `synthetic` (`shell`/`subagent`)
 * continuations—arrives in one response, clamped to `[baseLimit, maxRows]`. */
export function newestTurnRawLimit(
  rows: readonly Pick<ScalarMessage, "id" | "type" | "syntheticSource">[],
  baseLimit = MESSAGE_PAGE_SIZE,
  maxRows = MAX_NEWEST_TURN_ROWS,
): number {
  if (rows.length <= baseLimit) return baseLimit;
  const tail = rows.slice(-baseLimit);
  if (tail.some((row) => row.type === "user")) return baseLimit;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].type === "user") {
      return Math.min(maxRows, Math.max(baseLimit, rows.length - i));
    }
  }
  return rows.some((row) => row.type === "assistant")
    ? Math.min(maxRows, Math.max(baseLimit, rows.length))
    : baseLimit;
}

/** Whether a turn ending at `lastTurnSeq` has been settled by a following `idle`
 * row or subsequent turn anchor (`user` or `synthetic` `shell`/`subagent`). */
export function isTurnSettledByFollower(
  rows: readonly Pick<
    ScalarMessage,
    "id" | "type" | "syntheticSource" | "seq"
  >[],
  _turnID: string,
  lastTurnSeq: number,
): boolean {
  for (const row of rows) {
    if (row.seq <= lastTurnSeq) continue;
    if (row.type === "idle" || isTurnAnchorMessage(row)) return true;
  }
  return false;
}

type NativeModel = NonNullable<SelectionFact["model"]> & { provider: string };
type LatestPrompt = Pick<SelectionFact, "agent" | "variant"> & {
  id: string;
  model?: NativeModel;
};
type UsageTool = NonNullable<UsageCallFact["tools"]>[number];
type UsageMessage = Omit<UsageCallFact, "cost" | "timing" | "model"> & {
  turnID: string;
  cost: number | null;
  timing?: NativeTurnTiming;
  model: NativeModel;
};

export interface NativeTranscriptMetadata {
  prompt?: LatestPrompt;
  turnAnchor?: string;
  /** Currently open turn ID at the end of history (undefined when idle or at a boundary). */
  openTurn?: string;
  boundaries: ReplyRangeFact[];
  questionTurns?: readonly ReturnType<typeof questionTurnBoundaries>[number][];
  cutoffCreated?: number;
}

export interface ScalarMessage {
  images?: DigestImageFact[];
  id: string;
  type: NativeMessage["type"];
  /** Explicit native parent turn ID (`metadata.parentID`) on assistant rows. */
  parentID?: string;
  syntheticSource?: TurnAnchorSyntheticSource;
  seq: number;
  created: number;
  completed?: number;
  agent?: string;
  model?: MessageContext["model"];
  usage?: UsageMessage;
  timing?: TurnTimingEvidence;
  questions?: QuestionStep["questions"];
}
export interface TranscriptFacts {
  source: string;
  metadata: NativeTranscriptMetadata;
  questionSteps?: QuestionStep[];
  contexts: Record<string, MessageContext>;
  cutoffOrder?: number;
}
export interface TranscriptInput {
  sessionID: string;
  messages: string[];
  cutoff?: string;
  foreground?: boolean;
  purpose?: "history";
  /** The native session's live selection, see `liveTurnSelection`. */
  live?: TurnSelection;
}
export interface PrefetchInput extends TranscriptInput {
  before: string;
  limit: number;
}
export interface PrefetchPage {
  page: import("./messages.ts").NativePage;
  facts: TranscriptFacts;
}
export interface HelperAggregate {
  messageID: string;
  toolCount: number;
  current?: { name: string; title?: string; startedAt: number };
}

/** Run a bounded scalar SQL read under the native source owner's permit. */
export type TranscriptSQL = <T>(
  read: (sql: Pick<DatabaseSync, "prepare">) => T,
) => T | undefined | Promise<T | undefined>;
function questionCalls(
  content: readonly unknown[],
): QuestionStep["questions"] {
  return content.flatMap((value) => {
    const part = record(value), time = record(part.time);
    const id = text(part.id);
    if (part.type !== "tool" || part.name !== "question" || !id) return [];
    const at = time.ran ?? time.created;
    return [{ callID: id, askedAt: at == null ? undefined : millis(at) }];
  });
}

export function scalarMessage(
  raw: NativeMessage,
  seq: number,
  replyTo?: string,
): ScalarMessage {
  const model = "model" in raw && raw.model ? raw.model : undefined;
  const parentID = raw.type === "assistant"
    ? text(record(raw.metadata).parentID)
    : undefined;
  const syntheticSource = raw.type === "synthetic"
    ? syntheticSourceFromMetadata(raw.metadata)
    : undefined;
  const result: ScalarMessage = {
    images: nativeImageFacts(raw),
    id: raw.id,
    type: raw.type,
    ...(parentID ? { parentID } : {}),
    ...(syntheticSource ? { syntheticSource } : {}),
    seq,
    created: millis(raw.time.created),
    completed: "completed" in raw.time && raw.time.completed != null
      ? millis(raw.time.completed)
      : undefined,
    agent: "agent" in raw ? raw.agent : undefined,
    model: model
      ? {
        id: model.id,
        providerID: model.providerID,
        variant: model.variant ?? undefined,
      }
      : undefined,
  };
  if (raw.type === "assistant") {
    result.timing = timingEvidence(raw);
    const questions = questionCalls(raw.content);
    if (questions.length) result.questions = questions;
    result.usage = {
      sourceOrder: seq,
      id: raw.id,
      turnID: replyTo ?? raw.id,
      model: { provider: raw.model.providerID, model: raw.model.id },
      tokens: tokens(raw.tokens),
      cost: reported(raw.cost),
      completed: result.timing.terminal,
      time: { start: result.created, end: result.completed },
    };
    const timing = new TurnTimingAccumulator();
    timing.add(result.timing);
    result.usage.timing = timing.result();
  }
  return result;
}
export interface TurnSelection {
  agent?: string;
  model?: MessageContext["model"];
}

/** Prefer the actual assistant turn's selection over an older switch row. A
 * latest prompt with no reply yet runs with the live session selection: a
 * revert can delete the switch rows that made it, never their effect. Only
 * without either does the prior switch row speak. */
export function resolveTurnSelection(
  switched: TurnSelection,
  following?: TurnSelection,
  live?: TurnSelection,
): TurnSelection {
  return {
    agent: following?.agent ?? live?.agent ?? switched.agent,
    model: following?.model ?? live?.model ?? switched.model,
  };
}

/** The live selection speaks for the latest prompt only while it has no
 * reply, nothing was switched after it, and no staged rewind cuts history. */
export function unansweredRunsLive(
  unanswered: boolean,
  cutoff: string | undefined,
  switchedAfter: boolean,
  live: TurnSelection | undefined,
): TurnSelection | undefined {
  return unanswered && cutoff === undefined && !switchedAfter
    ? live
    : undefined;
}

/** The selection native runs the latest, unanswered prompt with: the live
 * session's. A staged rewind keeps history's selection at its cutoff. */
export function liveTurnSelection(
  raw: Pick<NativeSession, "agent" | "model" | "revert"> | undefined,
): TurnSelection | undefined {
  if (!raw || raw.revert?.messageID || (!raw.agent && !raw.model)) return;
  return {
    ...(raw.agent ? { agent: raw.agent } : {}),
    ...(raw.model
      ? {
        model: {
          id: raw.model.id,
          providerID: raw.model.providerID,
          variant: raw.model.variant ?? undefined,
        },
      }
      : {}),
  };
}

function parseModelRecord(raw: unknown): MessageContext["model"] {
  const model = record(raw);
  return typeof model.id === "string" && typeof model.providerID === "string"
    ? {
      id: model.id,
      providerID: model.providerID,
      variant: text(model.variant),
    }
    : undefined;
}

const TURN_CLOSING_TYPES = new Set<string>([
  "idle",
  "compaction",
  "agent-switched",
  "model-switched",
  "location-switched",
]);

/** Advance the open-turn tracker across chronological native messages,
 * honoring explicit native `parentID` provenance on assistant rows. */
export function advanceOpenTurn(
  openTurn: string | undefined,
  row: {
    id: string;
    type: string;
    parentID?: string;
    syntheticSource?: unknown;
    metadata?: unknown;
  },
  turnAnchor: string | undefined,
): string | undefined {
  if (isTurnAnchorMessage(row)) return row.id;
  if (row.type === "assistant") {
    return row.parentID ?? text(record(row.metadata).parentID) ?? turnAnchor ??
      row.id;
  }
  if (TURN_CLOSING_TYPES.has(row.type)) return undefined;
  return openTurn;
}

/** SQL expression matching `advanceOpenTurn` for the latest state-bearing row `alias`. */
function openTurnExprSQL(alias: string): string {
  return `CASE WHEN ${
    turnAnchorSQL(alias)
  } THEN ${alias}.id WHEN ${alias}.type='assistant' THEN COALESCE(CASE WHEN json_valid(${alias}.data) AND json_type(${alias}.data,'$.metadata.parentID')='text' THEN json_extract(${alias}.data,'$.metadata.parentID') ELSE NULL END,(SELECT u.id FROM session_message u WHERE u.session_id=${alias}.session_id AND ${
    turnAnchorSQL("u")
  } AND u.seq<=${alias}.seq ORDER BY u.seq DESC LIMIT 1),${alias}.id) ELSE NULL END`;
}

/** Resolve `replyTo` for a native row: assistant/idle always attach to the
 * latest turn anchor, while `system` attaches only when a turn is open
 * (leaving pre-prompt, post-idle, and post-boundary rows unattached). */
export function resolveMidTurnReplyTo(input: {
  type: NativeMessage["type"] | string;
  turnAnchor?: string;
  openTurn?: string;
}): string | undefined {
  if (input.type === "assistant" || input.type === "idle") {
    return input.turnAnchor;
  }
  if (input.type === "system") {
    return input.openTurn;
  }
  return undefined;
}

export function factsFrom(
  rows: readonly ScalarMessage[],
  wanted: readonly string[],
  cutoff?: string,
  live?: TurnSelection,
): TranscriptFacts {
  const contexts: TranscriptFacts["contexts"] = {},
    cutoffOrder = rows.find((r) => r.id === cutoff)?.seq;
  let replyTo: string | undefined,
    openTurn: string | undefined,
    agent: string | undefined,
    model: MessageContext["model"],
    prompt: LatestPrompt | undefined,
    latestContext: MessageContext | undefined;
  const boundaries = new Map<string, ReplyRangeFact>();
  const turnLastSeq = new Map<string, number>();
  const activeRows: ScalarMessage[] = [];
  const selected = new Set(wanted);
  const steps: QuestionStep[] = [];
  for (const row of rows) {
    if (cutoffOrder !== undefined && row.seq >= cutoffOrder) continue;
    activeRows.push(row);
    if (row.type === "agent-switched") {
      agent = row.agent;
    }
    if (row.type === "model-switched") {
      model = row.model;
    }
    if (isTurnAnchorMessage(row)) {
      replyTo = row.id;
    }
    if (row.type === "user") {
      prompt = {
        id: row.id,
        agent,
        model: model
          ? { provider: model.providerID, model: model.id }
          : undefined,
        variant: model?.variant,
      };
      latestContext = { order: row.seq, agent, model };
    }
    if (selected.has(row.id)) {
      contexts[row.id] = {
        ...(row.completed === undefined &&
            row.timing?.source === "legacy-migration" && row.timing.terminal
          ? { terminal: true }
          : {}),
        order: row.seq,
        replyTo: resolveMidTurnReplyTo({
          type: row.type,
          turnAnchor: replyTo,
          openTurn,
        }),
        agent,
        model,
      };
    }
    if (row.type === "assistant") {
      const turnID = replyTo ?? row.id, previous = boundaries.get(turnID);
      turnLastSeq.set(
        turnID,
        Math.max(turnLastSeq.get(turnID) ?? -Infinity, row.seq),
      );
      if (row.timing) {
        steps.push({
          messageID: row.id,
          turnID,
          timing: row.timing,
          questions: row.questions ?? [],
        });
      }
      boundaries.set(turnID, {
        turnID,
        firstID: previous?.firstID ?? row.id,
        lastID: row.id,
        complete: true,
      });
    }
    openTurn = advanceOpenTurn(openTurn, row, replyTo);
  }
  for (const row of activeRows) {
    if (row.type !== "assistant") continue;
    const ctx = contexts[row.id];
    if (!ctx) continue;
    const turnID = ctx.replyTo ?? row.id;
    const lastSeq = turnLastSeq.get(turnID) ?? row.seq;
    if (isTurnSettledByFollower(activeRows, turnID, lastSeq)) {
      ctx.turnSettled = true;
    }
  }
  if (prompt && latestContext) contexts[prompt.id] ??= latestContext;
  // Prefer the actual assistant turn's selection over an older switch row; fall
  // back to the prior switch row only when no assistant turn has run yet.
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (
      row.type !== "user" ||
      (cutoffOrder !== undefined && row.seq >= cutoffOrder)
    ) continue;
    let firstFollowing: ScalarMessage | undefined;
    let lastFollowing: ScalarMessage | undefined;
    for (let j = i + 1; j < rows.length; j++) {
      if (cutoffOrder !== undefined && rows[j].seq >= cutoffOrder) break;
      if (rows[j].type === "user") break;
      if (rows[j].type === "assistant") {
        firstFollowing ??= rows[j];
        lastFollowing = rows[j];
      }
    }
    const ctx = contexts[row.id];
    let postAgent: string | undefined;
    let postModel: MessageContext["model"] | undefined;
    let switchedAfter = false;
    if (prompt?.id === row.id) {
      const afterSeq = lastFollowing?.seq ?? row.seq;
      for (let j = i + 1; j < rows.length; j++) {
        if (cutoffOrder !== undefined && rows[j].seq >= cutoffOrder) break;
        if (rows[j].seq <= afterSeq) continue;
        if (rows[j].type === "agent-switched") {
          postAgent = rows[j].agent;
          switchedAfter = true;
        }
        if (rows[j].type === "model-switched") {
          postModel = rows[j].model;
          switchedAfter = true;
        }
      }
    }
    const runsLive = unansweredRunsLive(
      prompt?.id === row.id && !firstFollowing,
      cutoff,
      switchedAfter,
      live,
    );
    if (ctx && (firstFollowing || runsLive)) {
      const resolved = resolveTurnSelection(
        { agent: ctx.agent, model: ctx.model },
        firstFollowing
          ? { agent: firstFollowing.agent, model: firstFollowing.model }
          : undefined,
        runsLive,
      );
      ctx.agent = resolved.agent;
      ctx.model = resolved.model;
    }
    if (prompt?.id === row.id) {
      const turn = ctx ??
        resolveTurnSelection(
          { agent: prompt.agent },
          firstFollowing
            ? { agent: firstFollowing.agent, model: firstFollowing.model }
            : undefined,
          runsLive,
        );
      const activeModel = postModel ?? turn.model;
      prompt.agent = postAgent ?? turn.agent;
      prompt.model = activeModel
        ? { provider: activeModel.providerID, model: activeModel.id }
        : undefined;
      prompt.variant = activeModel?.variant;
    }
  }
  const selectedTurns = new Set(
    wanted.map((id) => contexts[id]?.replyTo ?? id),
  );
  const questionSteps = steps.filter((step) => selectedTurns.has(step.turnID));
  const questionTurns = questionTurnBoundaries(questionSteps);
  return {
    source: "api",
    contexts,
    cutoffOrder,
    ...(questionTurns.length ? { questionSteps } : {}),
    metadata: {
      prompt,
      ...(replyTo ? { turnAnchor: replyTo } : {}),
      ...(openTurn ? { openTurn } : {}),
      ...(questionTurns.length ? { questionTurns } : {}),
      boundaries: [...boundaries.values()].filter((b) =>
        wanted.some((id) =>
          contexts[id]?.replyTo === b.turnID || id === b.turnID
        )
      ),
      ...(cutoff
        ? { cutoffCreated: rows.find((r) => r.id === cutoff)?.created }
        : {}),
    },
  };
}
/** Worker-local scalar reader borrows its owner's proven native connection. */
export class TranscriptReads {
  constructor(
    readonly messages: Messages,
    readonly native: () => Pick<DatabaseSync, "prepare"> | undefined,
    readonly yieldRead: (signal: AbortSignal) => Promise<void> = async (
      signal,
    ) => {
      signal.throwIfAborted();
      await new Promise((r) => setTimeout(r, 0));
    },
    readonly source?: () => string,
    readonly observe?: (operation: string) => void,
  ) {}
  /** Exact body first: only a keyed native 404 can prove point absence. */
  async readRepair(
    id: string,
    messageID: string,
    signal: AbortSignal,
    readCutoff: () => Promise<string | undefined>,
  ): Promise<ReturnType<typeof mapMessage> | undefined> {
    const point = await this.messages.exact(id, messageID, signal);
    signal.throwIfAborted();
    if (point.state === "absent") return;
    const cutoff = await readCutoff();
    signal.throwIfAborted();
    const { contexts } = await this.facts({
      sessionID: id,
      messages: [messageID],
      cutoff,
    }, signal);
    signal.throwIfAborted();
    const context = contexts[messageID];
    if (context) return mapMessage(point.message, id, context);
  }

  /** On-view demand only. Bodies are discarded after each bounded API page;
   * background helper jobs continue to use helperAggregates exclusively. */
  async helperProgress(
    sessionID: string,
    signal: AbortSignal,
  ): Promise<HelperSummary> {
    let before: number | undefined, cursor: string | undefined, toolCount = 0;
    let current: HelperProgress["current"];
    const accept = (count: number, value: HelperProgress["current"]) => {
      toolCount += count;
      if (
        value && (!current || (value.startedAt ?? 0) > (current.startedAt ?? 0))
      ) current = value;
    };
    do {
      signal.throwIfAborted();
      const headers = this.sqlHeaders(sessionID, before, SCAN_ROWS);
      if (headers) {
        for (
          const row of this.helperAggregates(
            sessionID,
            headers.map((h) => h.id),
          ) ?? []
        ) {
          accept(
            row.toolCount,
            row.current,
          );
        }
        before = headers.at(-1)?.seq;
        if (headers.length < SCAN_ROWS) break;
      } else {
        const page = await this.messages.page(
          sessionID,
          SCAN_ROWS,
          cursor,
          signal,
        );
        for (const message of page.items) {
          if (message.type !== "assistant") continue;
          for (const part of message.content) {
            if (part.type !== "tool") continue;
            const active = part.state.status === "running" ||
              part.state.status === "streaming";
            const metadata = record(
              "metadata" in part.state ? part.state.metadata : undefined,
            );
            accept(
              1,
              active
                ? {
                  ...toolProgress(
                    part.name,
                    part.state.input,
                    metadata,
                    part.time.created,
                  ),
                }
                : undefined,
            );
          }
        }
        const next = page.next;
        if (!next) break;
        if (next === cursor || !page.items.length) {
          throw new Error("Native helper cursor did not advance");
        }
        cursor = next;
      }
      await this.yieldRead(signal);
    } while (true);
    signal.throwIfAborted();
    return {
      state: "ready",
      revision: 0,
      progress: knownDerived(
        { toolCount, ...(current ? { current } : {}) },
        sessionID,
        0,
      ),
    };
  }
  #migrationSQL(sql: Pick<DatabaseSync, "prepare">): string {
    const columns = new Set(
      sql.prepare("PRAGMA table_info(message)").all().map((row) =>
        String(row.name)
      ),
    );
    if (
      !["id", "session_id", "time_created", "time_updated", "data"].every((
        name,
      ) => columns.has(name))
    ) return "0";
    return `EXISTS(SELECT 1 FROM message old WHERE old.session_id=m.session_id AND old.id=m.id AND old.time_created=m.time_created AND CASE WHEN json_valid(old.data) AND json_valid(m.data) THEN json_extract(m.data,'$.time.created')=old.time_created AND json_extract(m.data,'$.time.streamed') IS NULL AND json_extract(old.data,'$.role')='assistant' AND json_extract(old.data,'$.providerID') IS json_extract(m.data,'$.model.providerID') AND json_extract(old.data,'$.modelID') IS json_extract(m.data,'$.model.id') AND (old.time_updated IS json_extract(m.data,'$.time.completed') OR (json_extract(m.data,'$.time.completed') IS NULL AND json_extract(old.data,'$.time.completed') IS NULL)) ELSE 0 END)`;
  }
  sqlHeaders(
    sessionID: string,
    before: number | undefined,
    limit: number,
    only?: readonly string[],
    after?: number,
    sql: Pick<DatabaseSync, "prepare"> | undefined = this.native(),
  ): ScalarMessage[] | undefined {
    if (!sql) return;
    const rows = sql.prepare(`SELECT id,type,seq,time_created,
      ${this.#migrationSQL(sql)} AS migrated,
      CASE WHEN m.type='assistant' THEN (SELECT json_group_array(json(clock)) FROM (
        SELECT json_object('id',json_extract(p.data,'$.id'),'type',p.type,'name',json_extract(p.data,'$.name'),'time',json(json_extract(p.data,'$.time'))) AS clock,p.ordinal AS ordinal FROM session_part p WHERE p.session_id=m.session_id AND p.message_id=m.id AND p.type='tool' AND json_valid(p.data)
        UNION ALL SELECT json_object('id',json_extract(p.value,'$.id'),'type',json_extract(p.value,'$.type'),'name',json_extract(p.value,'$.name'),'time',json(json_extract(p.value,'$.time'))),CAST(p.key AS INTEGER) FROM json_each(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,'$.content') p WHERE json_extract(p.value,'$.type')='tool'
        ORDER BY ordinal
      )) ELSE '[]' END AS clocks,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.time.created') AS native_created,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.time.streamed') AS streamed,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.error.type') AS error_type,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.finish') AS finish,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.time.completed') AS completed,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.agent') AS agent,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.model') AS model,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.cost') AS cost,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.tokens') AS tokens,
      CASE WHEN m.type='assistant' AND json_valid(data) AND json_type(data,'$.metadata.parentID')='text' THEN json_extract(data,'$.metadata.parentID') ELSE NULL END AS parent_id,
      CASE WHEN m.type='synthetic' AND json_valid(data) THEN json_extract(data,'$.metadata.source') ELSE NULL END AS synthetic_source,
      (SELECT u.id FROM session_message u WHERE u.session_id=m.session_id AND ${
      turnAnchorSQL("u")
    } AND u.seq<m.seq ORDER BY u.seq DESC LIMIT 1) AS turn_id
      FROM session_message m WHERE session_id=? AND ${
      only === undefined ? "seq<?" : "id IN (SELECT value FROM json_each(?))"
    } AND seq>? ORDER BY seq DESC LIMIT ?`)
      .all(
        ids.decode(sessionID),
        only === undefined
          ? before ?? Number.MAX_SAFE_INTEGER
          : JSON.stringify(only),
        after ?? -1,
        Math.min(SCAN_ROWS, limit),
      );
    const images = sqlImageFacts(sql, sessionID, rows.map((r) => String(r.id)));
    return rows.map((r) => {
      const model = r.model ? record(parseJson(String(r.model))) : {};
      const parentID = text(r.parent_id);
      const syntheticSource = isSyntheticTurnAnchorSource(r.synthetic_source)
        ? r.synthetic_source
        : undefined;
      const row: ScalarMessage = {
        images: images.get(String(r.id)),
        id: String(r.id),
        type: r.type as NativeMessage["type"],
        ...(parentID ? { parentID } : {}),
        ...(syntheticSource ? { syntheticSource } : {}),
        seq: Number(r.seq),
        created: r.native_created == null
          ? Number(r.time_created)
          : millis(r.native_created),
        completed: r.completed == null ? undefined : millis(r.completed),
        agent: text(r.agent),
        model:
          typeof model.id === "string" && typeof model.providerID === "string"
            ? {
              id: model.id,
              providerID: model.providerID,
              variant: text(model.variant),
            }
            : undefined,
      };
      if (row.type === "assistant") {
        const clocks = parseJson<unknown[]>(String(r.clocks ?? "[]"));
        const questions = questionCalls(clocks);
        if (questions.length) row.questions = questions;
        row.timing = timingEvidence({
          time: {
            created: row.created,
            completed: row.completed,
            streamed: r.streamed,
          },
          error: r.error_type == null ? undefined : { type: r.error_type },
          finish: r.finish,
          content: clocks,
        }, !!r.migrated);
        row.usage = {
          sourceOrder: row.seq,
          id: row.id,
          turnID: text(r.turn_id) ?? row.id,
          model: {
            provider: row.model?.providerID ?? "",
            model: row.model?.id ?? "",
          },
          tokens: tokens(r.tokens ? parseJson(String(r.tokens)) : undefined),
          cost: reported(r.cost),
          completed: row.timing.terminal,
          time: { start: row.created, end: row.completed },
        };
        const timing = new TurnTimingAccumulator();
        timing.add(row.timing);
        row.usage.timing = timing.result();
      }
      return row;
    });
  }
  async scan(
    sessionID: string,
    signal: AbortSignal,
    consume: (
      rows: ScalarMessage[],
    ) => boolean | void | Promise<boolean | void>,
    purpose?: MessageReadPurpose,
  ): Promise<void> {
    let before: number | undefined, cursor: string | undefined, order = 0;
    do {
      signal.throwIfAborted();
      const sql = this.sqlHeaders(sessionID, before, SCAN_ROWS);
      let rows: ScalarMessage[];
      if (sql) {
        rows = sql;
        before = rows.at(-1)?.seq;
      } else {
        const page = await this.messages.page(
          sessionID,
          SCAN_ROWS,
          cursor,
          signal,
          undefined,
          purpose,
        );
        cursor = page.next;
        rows = [...page.items].reverse().map((raw) =>
          scalarMessage(raw, --order)
        );
      }
      const proceed = await consume(rows);
      if (proceed === false) break;
      if (rows.length < SCAN_ROWS || (!sql && !cursor)) break;
      await this.yieldRead(signal);
    } while (true);
  }
  async facts(
    input: TranscriptInput,
    signal: AbortSignal,
  ): Promise<TranscriptFacts> {
    const native = await this.readSqlFacts(input, signal, (read) => {
      const sql = this.native();
      return sql && read(sql);
    });
    return native ?? await this.readScannedFacts(input, signal);
  }
  /** SQL-only: the caller owns the source proof and chooses any fallback. */
  async readSqlFacts(
    input: TranscriptInput,
    signal: AbortSignal,
    readSql: TranscriptSQL,
  ): Promise<TranscriptFacts | undefined> {
    signal.throwIfAborted();
    const native = await readSql((sql) => this.sqlFacts(input, sql));
    signal.throwIfAborted();
    if (!native) return;
    const steps = await this.#sqlQuestionSteps(
      input.sessionID,
      native.metadata.boundaries,
      signal,
      readSql,
    );
    signal.throwIfAborted();
    if (steps.length) {
      native.questionSteps = steps;
      native.metadata.questionTurns = questionTurnBoundaries(steps);
    }
    return native;
  }
  async readScannedFacts(
    input: TranscriptInput,
    signal: AbortSignal,
    source?: string,
  ): Promise<TranscriptFacts> {
    // Fallback retains only scalar headers. Body pages are discarded on each chunk.
    const rows: ScalarMessage[] = [];
    const wanted = new Set([
      ...input.messages,
      ...(input.cutoff ? [input.cutoff] : []),
    ]);
    let oldest = Infinity;
    await this.scan(input.sessionID, signal, (chunk) => {
      rows.push(...chunk);
      for (const row of chunk) {
        if (wanted.delete(row.id)) oldest = Math.min(oldest, row.seq);
      }
      if (
        !wanted.size &&
        chunk.some((row) => row.type === "user" && row.seq <= oldest)
      ) return false;
    }, input.purpose ?? (input.foreground ? "foreground" : undefined));
    return {
      ...factsFrom(
        rows.sort((a, b) => a.seq - b.seq),
        input.messages,
        input.cutoff,
        input.live,
      ),
      source: source ??
        (this.native()
          ? `api:fallback:${this.source?.() ?? "sql"}`
          : this.source?.() ?? "api"),
    };
  }
  async #sqlQuestionSteps(
    sessionID: string,
    boundaries: readonly ReplyRangeFact[],
    signal: AbortSignal,
    readSql: TranscriptSQL,
  ) {
    const session = ids.decode(sessionID);
    function questionRange(
      sql: Pick<DatabaseSync, "prepare">,
      firstID: string,
      lastID: string,
    ) {
      const range = sql.prepare(
        `SELECT MIN(seq) AS first,MAX(seq) AS last FROM session_message WHERE session_id=? AND id IN (?,?)`,
      ).get(session, firstID, lastID);
      if (range?.first == null || range.last == null) return;
      const first = Number(range.first), last = Number(range.last);
      const hasQuestion = sql.prepare(
        `SELECT 1 FROM session_message m WHERE session_id=? AND seq BETWEEN ? AND ? AND type='assistant' AND (
      EXISTS(SELECT 1 FROM session_part p WHERE p.session_id=m.session_id AND p.message_id=m.id AND p.type='tool' AND json_valid(p.data) AND json_extract(p.data,'$.name')='question') OR
      EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,'$.content') p WHERE json_extract(p.value,'$.type')='tool' AND json_extract(p.value,'$.name')='question')
    ) LIMIT 1`,
      ).get(session, first, last);
      if (hasQuestion) return { first, last };
    }
    const turns: QuestionStep[] = [];
    for (const { turnID, firstID, lastID } of boundaries) {
      signal.throwIfAborted();
      if (!firstID || !lastID) continue;
      const range = await readSql((sql) => questionRange(sql, firstID, lastID));
      if (!range) continue;
      const { first, last } = range;
      let before = last + 1;
      const steps: QuestionStep[] = [];
      while (before > first) {
        signal.throwIfAborted();
        const batch = await readSql((sql) =>
          this.sqlHeaders(
            sessionID,
            before,
            SCAN_ROWS,
            undefined,
            first - 1,
            sql,
          )
        ) ?? [];
        for (const row of batch) {
          if (row.timing) {
            steps.push({
              messageID: row.id,
              turnID,
              timing: row.timing,
              questions: row.questions ?? [],
            });
          }
        }
        if (batch.length < SCAN_ROWS) {
          break;
        }
        before = batch[batch.length - 1].seq;
        await this.yieldRead(signal);
      }
      turns.push(...steps.reverse());
    }
    return turns;
  }
  sqlFacts(
    input: TranscriptInput,
    sql: Pick<DatabaseSync, "prepare"> | undefined = this.native(),
  ): TranscriptFacts | undefined {
    if (!sql) return;
    const sid = ids.decode(input.sessionID),
      cutoff = input.cutoff
        ? sql.prepare(
          "SELECT seq,time_created FROM session_message WHERE session_id=? AND id=?",
        ).get(sid, input.cutoff)
        : undefined;
    if (input.cutoff && !cutoff) return;
    const end = cutoff ? Number(cutoff.seq) : Number.MAX_SAFE_INTEGER;
    const latest = sql.prepare(
      "SELECT id,seq FROM session_message WHERE session_id=? AND type='user' AND seq<? ORDER BY seq DESC LIMIT 1",
    ).get(sid, end);
    const latestAnchor = sql.prepare(
      `SELECT id FROM session_message m WHERE m.session_id=? AND ${
        turnAnchorSQL("m")
      } AND m.seq<? ORDER BY m.seq DESC LIMIT 1`,
    ).get(sid, end);
    const latestOpenTurnRow = sql.prepare(
      `SELECT ${openTurnExprSQL("s")} AS open_turn
      FROM session_message s
      WHERE s.session_id=? AND s.seq<? AND (${
        turnAnchorSQL("s")
      } OR s.type IN ('assistant','idle','compaction','agent-switched','model-switched','location-switched'))
      ORDER BY s.seq DESC LIMIT 1`,
    ).get(sid, end);
    const latestOpenTurn = text(latestOpenTurnRow?.open_turn);
    const wanted = [
      ...new Set([...input.messages, ...(latest ? [String(latest.id)] : [])]),
    ];
    const rows = sql.prepare(`SELECT id,type,seq,
      ${this.#migrationSQL(sql)} AS migrated,
      CASE WHEN m.type='synthetic' AND json_valid(data) THEN json_extract(data,'$.metadata.source') ELSE NULL END AS synthetic_source,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.outcome') AS outcome,
      json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,'$.time.completed') AS completed,
      (SELECT u.id FROM session_message u WHERE u.session_id=m.session_id AND ${
      turnAnchorSQL("u")
    } AND u.seq<=m.seq ORDER BY u.seq DESC LIMIT 1) AS turn_id,
      CASE WHEN m.type='system' THEN (
        SELECT ${openTurnExprSQL("s")}
        FROM session_message s
        WHERE s.session_id=m.session_id AND s.seq<m.seq AND (${
      turnAnchorSQL("s")
    } OR s.type IN ('assistant','idle','compaction','agent-switched','model-switched','location-switched'))
        ORDER BY s.seq DESC LIMIT 1
      ) ELSE NULL END AS open_turn,
      (SELECT json_extract(CASE WHEN json_valid(a.data) THEN a.data ELSE '{}' END,'$.agent') FROM session_message a WHERE a.session_id=m.session_id AND a.type='agent-switched' AND a.seq<=m.seq ORDER BY a.seq DESC LIMIT 1) AS agent,
      (SELECT json_extract(CASE WHEN json_valid(a.data) THEN a.data ELSE '{}' END,'$.model') FROM session_message a WHERE a.session_id=m.session_id AND a.type='model-switched' AND a.seq<=m.seq ORDER BY a.seq DESC LIMIT 1) AS model,
      (SELECT json_object('agent',json_extract(a.data,'$.agent'),'model',json_extract(a.data,'$.model')) FROM session_message a WHERE a.session_id=m.session_id AND a.type='assistant' AND a.seq>m.seq AND a.seq<? AND a.seq<COALESCE((SELECT MIN(u.seq) FROM session_message u WHERE u.session_id=m.session_id AND u.type='user' AND u.seq>m.seq),9223372036854775807) AND json_valid(a.data) ORDER BY a.seq LIMIT 1) AS following
      FROM session_message m WHERE session_id=? AND id IN (SELECT value FROM json_each(?)) AND seq<? ORDER BY seq`)
      .all(end, sid, JSON.stringify(wanted), end);
    if (
      input.messages.some((id) =>
        !rows.some((r) => r.id === id) && id !== input.cutoff
      )
    ) return;
    const contexts: TranscriptFacts["contexts"] = {};
    for (const row of rows) {
      const followingRaw = row.type === "user" && row.following
        ? record(parseJson(String(row.following)))
        : undefined;
      const switched: TurnSelection = {
        agent: text(row.agent),
        model: row.model
          ? parseModelRecord(parseJson(String(row.model)))
          : undefined,
      };
      const following: TurnSelection | undefined = followingRaw
        ? {
          agent: text(followingRaw.agent),
          model: parseModelRecord(followingRaw.model),
        }
        : undefined;
      const resolved = resolveTurnSelection(switched, following);
      const turnAnchor = row.type === "idle" && row.outcome === "failed"
        ? this.#pendingInput(sql, sid, Number(row.seq)) ?? text(row.turn_id)
        : text(row.turn_id);
      contexts[String(row.id)] = {
        ...(row.type === "assistant" && row.completed == null && row.migrated
          ? { terminal: true }
          : {}),
        order: Number(row.seq),
        replyTo: resolveMidTurnReplyTo({
          type: String(row.type),
          turnAnchor,
          openTurn: text(row.open_turn),
        }),
        agent: resolved.agent,
        model: resolved.model,
      };
    }
    const boundaries: ReplyRangeFact[] = [];
    const settledTurns = new Set<string>();
    const turns = [
      ...new Set(
        [
          ...Object.values(contexts).flatMap((c) =>
            c.replyTo ? [c.replyTo] : []
          ),
          ...rows.filter((r) =>
            isTurnAnchorMessage({
              type: String(r.type),
              syntheticSource: r.synthetic_source,
            }) && input.messages.includes(String(r.id))
          ).map((r) => String(r.id)),
        ],
      ),
    ];
    for (const turnID of turns) {
      const user = sql.prepare(
        "SELECT seq FROM session_message WHERE session_id=? AND id=?",
      ).get(sid, turnID);
      if (!user) continue;
      const start = Number(user.seq);
      const next = sql.prepare(
        `SELECT MIN(seq) AS seq FROM session_message u WHERE u.session_id=? AND ${
          turnAnchorSQL("u")
        } AND u.seq>?`,
      ).get(sid, start);
      const limit = Math.min(end, next?.seq == null ? end : Number(next.seq));
      const first = sql.prepare(
          "SELECT id FROM session_message WHERE session_id=? AND type='assistant' AND seq>? AND seq<? ORDER BY seq LIMIT 1",
        ).get(sid, start, limit),
        last = sql.prepare(
          "SELECT id,seq FROM session_message WHERE session_id=? AND type='assistant' AND seq>? AND seq<? ORDER BY seq DESC LIMIT 1",
        ).get(sid, start, limit);
      boundaries.push({
        turnID,
        firstID: first ? String(first.id) : undefined,
        lastID: last ? String(last.id) : undefined,
        complete: true,
      });
      if (last?.seq != null) {
        const settledByAnchor = next?.seq != null && Number(next.seq) < end;
        const settledByIdle = !settledByAnchor && !!sql.prepare(
          "SELECT 1 FROM session_message WHERE session_id=? AND type='idle' AND seq>? AND seq<? LIMIT 1",
        ).get(sid, Number(last.seq), limit);
        if (settledByAnchor || settledByIdle) settledTurns.add(turnID);
      }
    }
    for (const row of rows) {
      if (row.type !== "assistant") continue;
      const rowCtx = contexts[String(row.id)];
      if (!rowCtx) continue;
      if (rowCtx.replyTo) {
        if (settledTurns.has(rowCtx.replyTo)) rowCtx.turnSettled = true;
      } else {
        const followed = !!sql.prepare(
          `SELECT 1 FROM session_message t WHERE t.session_id=? AND t.seq>? AND t.seq<? AND (t.type='idle' OR ${
            turnAnchorSQL("t")
          }) LIMIT 1`,
        ).get(sid, Number(row.seq), end);
        if (followed) rowCtx.turnSettled = true;
      }
    }
    const ctx = latest ? contexts[String(latest.id)] : undefined;
    const lastAssistant = latest
      ? sql.prepare(
        "SELECT MAX(seq) AS seq FROM session_message WHERE session_id=? AND type='assistant' AND seq>? AND seq<?",
      ).get(sid, Number(latest.seq), end)
      : undefined;
    const afterSeq = latest
      ? (lastAssistant?.seq != null
        ? Number(lastAssistant.seq)
        : Number(latest.seq))
      : 0;
    const selectedAgent = latest
      ? sql.prepare(
        "SELECT json_extract(data,'$.agent') AS agent FROM session_message WHERE session_id=? AND type='agent-switched' AND seq>? AND seq<? AND json_valid(data) ORDER BY seq DESC LIMIT 1",
      ).get(sid, afterSeq, end)
      : undefined;
    const selectedModel = latest
      ? sql.prepare(
        "SELECT json_extract(data,'$.model') AS model FROM session_message WHERE session_id=? AND type='model-switched' AND seq>? AND seq<? AND json_valid(data) ORDER BY seq DESC LIMIT 1",
      ).get(sid, afterSeq, end)
      : undefined;
    const postModel = selectedModel?.model
      ? parseModelRecord(parseJson(String(selectedModel.model)))
      : undefined;
    const runsLive = unansweredRunsLive(
      !!latest && lastAssistant?.seq == null,
      input.cutoff,
      !!selectedAgent || !!selectedModel,
      input.live,
    );
    if (ctx && runsLive) {
      const resolved = resolveTurnSelection(ctx, undefined, runsLive);
      ctx.agent = resolved.agent;
      ctx.model = resolved.model;
    }
    const activeModel = postModel ?? ctx?.model;
    return {
      source: this.source?.() ?? "sql",
      contexts,
      cutoffOrder: cutoff ? Number(cutoff.seq) : undefined,
      metadata: {
        prompt: latest
          ? {
            id: String(latest.id),
            agent: text(selectedAgent?.agent) ?? ctx?.agent,
            model: activeModel
              ? { provider: activeModel.providerID, model: activeModel.id }
              : undefined,
            variant: activeModel?.variant,
          }
          : undefined,
        ...(latestAnchor?.id ? { turnAnchor: String(latestAnchor.id) } : {}),
        ...(latestOpenTurn ? { openTurn: latestOpenTurn } : {}),
        boundaries,
        cutoffCreated: cutoff ? Number(cutoff.time_created) : undefined,
      },
    };
  }
  /** Selection can fail before inbox promotion. Reconstruct the native next
   * input at this durable boundary, not today's inbox or event arrival order.
   * Only IDs, kinds and delivery scalars leave the proven read-only source. */
  #pendingInput(
    sql: Pick<DatabaseSync, "prepare">,
    sid: string,
    through: number,
  ): string | undefined {
    const journal = sql.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='event'",
    ).get() && sql.prepare(
      "SELECT 1 FROM event WHERE aggregate_id=? AND type='session.inbox.enqueued.1' AND seq<? LIMIT 1",
    ).get(sid, through);
    if (journal) {
      const row = sql.prepare(`WITH pending AS (
      SELECT json_extract(e.data,'$.inboxID') AS id,
        json_extract(e.data,'$.item.type') AS kind,e.seq,
        COALESCE((SELECT json_extract(c.data,'$.delivery') FROM event c
          WHERE c.aggregate_id=e.aggregate_id AND c.type='session.inbox.delivery.changed.1'
          AND json_extract(c.data,'$.inboxID')=json_extract(e.data,'$.inboxID')
          AND c.seq>e.seq AND c.seq<? ORDER BY c.seq DESC LIMIT 1),
          json_extract(e.data,'$.item.delivery')) AS delivery
      FROM event e WHERE e.aggregate_id=? AND e.type='session.inbox.enqueued.1' AND e.seq<?
        AND NOT EXISTS (SELECT 1 FROM event r WHERE r.aggregate_id=e.aggregate_id
          AND r.type IN ('session.inbox.delivered.1','session.inbox.cancelled.1')
          AND r.seq>e.seq AND r.seq<?
          AND json_extract(r.data,'$.inboxID')=json_extract(e.data,'$.inboxID'))
    ) SELECT id,kind FROM pending ORDER BY CASE delivery WHEN 'steer' THEN 0 ELSE 1 END,seq LIMIT 1`)
        .get(through, sid, through, through);
      // Empty historical pending state is authoritative too.
      return row?.kind === "user" ? text(row.id) : undefined;
    }
    // Stock services leave the journal empty. Current inbox state establishes a
    // first failure only while the native transcript remains at that edge.
    const latest = sql.prepare(
      "SELECT MAX(seq) AS seq FROM session_message WHERE session_id=?",
    ).get(sid);
    if (Number(latest?.seq) > through) return;
    if (
      sql.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_inbox'",
      ).get()
    ) {
      const pending = sql.prepare(
        "SELECT id,type FROM session_inbox WHERE session_id=? AND enqueued_seq<? ORDER BY CASE delivery WHEN 'steer' THEN 0 ELSE 1 END,enqueued_seq LIMIT 1",
      ).get(sid, through);
      return pending?.type === "user" ? text(pending.id) : undefined;
    }
  }
  /** Background helper acquisition returns at most one scalar aggregate per
   * admitted message, never tool-detail rows or native input/output bodies. */
  helperAggregates(
    sessionID: string,
    messageIDs: readonly string[],
  ): HelperAggregate[] | undefined {
    const sql = this.native();
    if (!sql) return;
    if (messageIDs.length > SCAN_ROWS) {
      throw new RangeError(
        "Helper aggregate message batch exceeds native row limit",
      );
    }
    if (!messageIDs.length) return [];
    this.observe?.("helpers");
    // Match stock V2's scalar stats projection for split and legacy inline
    // storage. Aggregation stays in SQLite; even a message with many tool calls
    // contributes one count/current row to the worker.
    const rows = sql.prepare(`WITH calls AS MATERIALIZED (
      SELECT message_id,ordinal,0 AS source,
        json_extract(data,'$.name') AS name,
        json_extract(data,'$.state.status') AS status,
        ${toolScalarSQL("data")} AS scalar,
        json_extract(data,'$.time.created') AS created
      FROM session_part WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?)) AND type='tool' AND json_valid(data)
      UNION ALL
      SELECT m.id,p.key,1,
        json_extract(p.value,'$.name'),json_extract(p.value,'$.state.status'),
        ${toolScalarSQL("p.value")},
        json_extract(p.value,'$.time.created')
      FROM session_message m,json_each(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,'$.content') p
      WHERE m.session_id=? AND m.id IN (SELECT value FROM json_each(?)) AND m.type='assistant' AND json_extract(p.value,'$.type')='tool'
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY message_id ORDER BY CASE WHEN status IN ('running','streaming') THEN 0 ELSE 1 END,created DESC,source DESC,ordinal DESC) AS rank FROM calls
    ) SELECT message_id,count(*) AS tool_count,
      max(CASE WHEN rank=1 AND status IN ('running','streaming') THEN name END) AS current_name,
      max(CASE WHEN rank=1 AND status IN ('running','streaming') THEN scalar END) AS current_scalar,
      max(CASE WHEN rank=1 AND status IN ('running','streaming') THEN created END) AS current_created
      FROM ranked GROUP BY message_id ORDER BY message_id`).all(
      ids.decode(sessionID),
      JSON.stringify(messageIDs),
      ids.decode(sessionID),
      JSON.stringify(messageIDs),
    );
    return rows.map((row) => ({
      messageID: String(row.message_id),
      toolCount: Number(row.tool_count),
      ...(typeof row.current_name === "string"
        ? {
          current: (() => {
            const p = record(parseJson(String(row.current_scalar))),
              state = record(p.state);
            return toolProgress(
              row.current_name,
              state.input,
              state.metadata,
              row.current_created,
            );
          })(),
        }
        : {}),
    }));
  }
  /** On-intent tool labels: split rows plus legacy inline content after them. */
  tools(
    sessionID: string,
    messageIDs: string[],
  ): {
    messageID: string;
    tool: UsageTool;
    child?: string;
    status: string;
    created: number;
    completed?: number;
  }[] | undefined {
    const sql = this.native();
    if (!sql) return;
    this.observe?.("tools");
    const extract = (data: string, ordinal: number, messageID: string) => {
      const p = record(parseJson(data)),
        state = record(p.state),
        meta = record(state.metadata),
        time = record(p.time);
      if (
        p.type !== "tool" || typeof p.id !== "string" ||
        typeof p.name !== "string"
      ) return [];
      const interpreted = interpretTool(p.name, state.input, meta);
      return [{
        messageID,
        tool: {
          id: partID(messageID, "tool", p.id),
          name: interpreted.sourceName,
          summary: interpreted.title,
        },
        child: interpreted.child,
        status: text(state.status) ?? "running",
        created: millis(time.created),
        completed: time.completed == null ? undefined : millis(time.completed),
        ordinal,
      }];
    };
    const rows = sql.prepare(
      `SELECT message_id,ordinal,${
        toolScalarSQL("data")
      } AS scalar FROM session_part WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?)) AND type='tool' AND json_valid(data) ORDER BY message_id,ordinal`,
    ).all(ids.decode(sessionID), JSON.stringify(messageIDs));
    const result = rows.flatMap((r) =>
      extract(String(r.scalar), Number(r.ordinal), String(r.message_id))
    );
    const inline = sql.prepare(
      `SELECT m.id,p.key,${
        toolScalarSQL("p.value")
      } AS scalar FROM session_message m,json_each(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,'$.content') p WHERE m.session_id=? AND m.id IN (SELECT value FROM json_each(?)) AND json_extract(p.value,'$.type')='tool' ORDER BY m.seq,p.key`,
    ).all(ids.decode(sessionID), JSON.stringify(messageIDs));
    result.push(
      ...inline.flatMap((r) =>
        extract(String(r.scalar), Number(r.key), String(r.id))
      ),
    );
    return result;
  }
}

export async function readNativeUsage(
  source: NativeTranscriptSource,
  messages: Messages,
  id: string,
  turnID: string,
  signal: AbortSignal,
): Promise<{
  calls: ReturnType<typeof collectNativeUsageCalls>;
  aggregation: "reported";
  summary: { timing?: NativeTurnTiming };
}> {
  return await withNativeTranscriptDb(source, signal, function read(sql) {
    const reads = new TranscriptReads(messages, () => sql);
    const all: ScalarMessage[] = [];
    let before: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const batch = reads.sqlHeaders(id, before, SCAN_ROWS);
      if (!batch?.length) break;
      all.push(...batch);
      if (batch.length < SCAN_ROWS) break;
      before = batch.at(-1)!.seq;
    }
    all.reverse();
    const turnRows: ScalarMessage[] = [];
    let currentTurn: string | undefined;
    let settled = false;
    for (const row of all) {
      if (isTurnAnchorMessage(row)) {
        if (currentTurn === turnID) settled = true;
        currentTurn = row.id;
      } else if (currentTurn === turnID) {
        if (row.type === "idle") settled = true;
        else if (row.usage) {
          turnRows.push({ ...row, usage: { ...row.usage, turnID } });
        }
      }
    }
    const turnTiming = new TurnTimingAccumulator();
    for (const row of turnRows) {
      if (row.timing) {
        turnTiming.add(
          settled ? { ...row.timing, terminal: true } : row.timing,
        );
      }
    }
    const timing = turnTiming.result();
    const calls = collectNativeUsageCalls(turnRows, turnID, settled);
    const labels = reads.tools(id, calls.map((c) => c.id));
    if (labels) attachNativeUsageTools(calls, labels);
    return {
      calls,
      aggregation: "reported" as const,
      summary: { timing },
    };
  });
}

export async function readNativeImages(
  source: NativeTranscriptSource,
  messages: Messages,
  input: {
    id: string;
    source: "attached" | "tool";
    before?: [number, string, string];
    filter?: string;
    limit: number;
  },
  signal: AbortSignal,
): Promise<{
  items: (DigestImageFact & { messageID: string; created: number })[];
  count: number;
  complete: boolean;
  next?: [number, string, string];
}> {
  return await withNativeTranscriptDb(source, signal, function read(sql) {
    const reads = new TranscriptReads(messages, () => sql);
    const needle = input.filter?.toLowerCase();
    const matched: (DigestImageFact & {
      messageID: string;
      created: number;
      seq: number;
    })[] = [];
    let before: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const batch = reads.sqlHeaders(input.id, before, SCAN_ROWS);
      if (!batch?.length) break;
      for (const row of batch) {
        for (const image of row.images ?? []) {
          if (image.source !== input.source) continue;
          if (needle && !image.name.toLowerCase().includes(needle)) continue;
          matched.push({
            ...image,
            messageID: row.id,
            created: row.created,
            seq: row.seq,
          });
        }
      }
      if (batch.length < SCAN_ROWS) break;
      before = batch.at(-1)!.seq;
    }
    matched.sort((a, b) =>
      b.seq - a.seq ||
      (a.messageID < b.messageID ? 1 : a.messageID > b.messageID ? -1 : 0) ||
      (a.partID < b.partID ? 1 : a.partID > b.partID ? -1 : 0)
    );
    const count = matched.length;
    const filtered = input.before
      ? matched.filter((row) => {
        const [seq, msg, part] = input.before!;
        if (row.seq !== seq) return row.seq < seq;
        if (row.messageID !== msg) return row.messageID < msg;
        return row.partID < part;
      })
      : matched;
    const more = filtered.length > input.limit;
    const page = filtered.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ seq: _, ...item }) => item),
      count,
      complete: true,
      ...(more && last
        ? {
          next: [last.seq, last.messageID, last.partID] as [
            number,
            string,
            string,
          ],
        }
        : {}),
    };
  });
}
