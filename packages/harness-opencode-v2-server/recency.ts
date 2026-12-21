// SPDX-License-Identifier: LGPL-3.0-only
import type { NativeReadLane } from "./native-readiness.ts";
import type { V2Client } from "./client.ts";
import type { NativeSession } from "./metadata.ts";

/** Non-work control records that do not start a new turn between two idles. */
export const NON_WORK_SWITCH_TYPES: readonly string[] = [
  "location-switched",
  "model-switched",
  "agent-switched",
];

/** Qualifying-idle checks after m.type='idle' (allows callers to keep +m.type='idle'). */
export function qualifyingIdleBodySql(alias = "m"): string {
  const switches = NON_WORK_SWITCH_TYPES.map((kind) => `'${kind}'`).join(",");
  return `json_valid(${alias}.data) AND json_extract(${alias}.data,'$.outcome') IN ('succeeded','failed','interrupted') AND coalesce((SELECT prev.type FROM session_message prev WHERE prev.session_id=${alias}.session_id AND prev.seq<${alias}.seq AND prev.type NOT IN (${switches}) ORDER BY prev.seq DESC LIMIT 1),'')<>'idle'`;
}

/** Canonical V2 qualifying-idle SQL predicate: an idle record is a real terminal
 * run iff its immediately preceding non-switch message is not already idle. */
export function qualifyingIdlePredicateSql(alias = "m"): string {
  return `${alias}.type='idle' AND ${qualifyingIdleBodySql(alias)}`;
}

/** In-memory mirror of qualifyingIdlePredicateSql for descending API message lists. */
export function isQualifyingIdleMessage(
  message: { type: string; outcome?: unknown },
  previousNonSwitchType?: string,
): boolean {
  return message.type === "idle" &&
    ["succeeded", "failed", "interrupted"].includes(String(message.outcome)) &&
    previousNonSwitchType !== "idle";
}

/** True when raw session metadata may reflect an empty trailing succeeded idle. */
export function needsQualifyingIdleCheck(
  raw: {
    outcome?: unknown;
    time: { busy?: unknown; updated?: unknown; idle?: unknown };
  },
  previous?: { outcome?: unknown; terminal?: number },
  observedWork = false,
): boolean {
  if (raw.outcome !== "succeeded") return false;
  const idle = time(raw.time.idle);
  if (idle <= 0) return false;
  if (time(raw.time.busy) > time(raw.time.updated)) return true;
  return !observedWork &&
    previous?.outcome === "failed" &&
    (previous.terminal ?? 0) > 0 &&
    idle > (previous.terminal ?? 0);
}

/** Apply the resolved qualifying idle message onto raw session metadata. */
export function applyEffectiveIdle<
  T extends {
    time: { created: unknown; busy?: unknown; idle?: unknown };
    outcome?: unknown;
  },
>(
  raw: T,
  effectiveIdle:
    | {
      id?: string;
      type: "idle";
      outcome?: unknown;
      time: { created: unknown };
      error?: unknown;
    }
    | undefined,
  sawAnyIdle: boolean,
): T & { runID?: string; terminalError?: unknown } {
  if (!effectiveIdle) {
    if (!sawAnyIdle) return raw;
    const { idle: _ignored, ...restTime } = raw.time;
    return {
      ...raw,
      time: restTime as T["time"],
      outcome: undefined,
    };
  }
  const idleTime = time(effectiveIdle.time.created);
  const outcome = effectiveIdle.outcome;
  return {
    ...raw,
    time: { ...raw.time, idle: idleTime },
    outcome,
    ...(typeof effectiveIdle.id === "string" && effectiveIdle.id
      ? { runID: effectiveIdle.id }
      : {}),
    ...(outcome === "failed" && effectiveIdle.error !== undefined
      ? { terminalError: effectiveIdle.error }
      : {}),
  };
}

export async function readSessionActivity(
  client: V2Client,
  sessionID: string,
  signal: AbortSignal | undefined,
  lane: NativeReadLane,
): Promise<NativeSession> {
  return await withSessionActivity(
    client,
    await client.read(
      (api) => api.session.get({ sessionID }, { signal }),
      signal,
      lane,
    ),
    signal,
    lane === "background" ? lane : "bulk",
  );
}

const clocks = ["created", "busy", "idle"] as const;
const activityKinds = [
  "user",
  "assistant",
  "synthetic",
  "system",
  "skill",
  "shell",
  "compaction",
];
function time(value: unknown): number {
  const result = typeof value === "number"
    ? value
    : typeof value === "string"
    ? Date.parse(value)
    : 0;
  return Number.isFinite(result) ? result : 0;
}
/** Session.Info busy/idle are execution clocks; generic updated is metadata.
 * Shell and imported message activity additionally comes from message clocks. */
export function sessionRecency(
  value: { created: unknown; busy?: unknown; idle?: unknown },
  message?: unknown,
): number {
  return Math.max(...clocks.map((key) => time(value[key])), time(message));
}
/** Same clock definition for worker-owned scalar SQL, including keyset ordering. */
export function sessionRecencySql(
  columns: ReadonlySet<string>,
  messages: boolean,
): string {
  const values = clocks.map((key) =>
    columns.has(`time_${key}`) ? `coalesce(s.time_${key},0)` : "0"
  );
  if (messages) {
    values.push(
      `coalesce((SELECT max(m.time_created,coalesce(json_extract(m.data,'$.time.completed'),0)) FROM session_message m WHERE m.session_id=s.id AND m.type IN (${
        activityKinds.map((kind) => `'${kind}'`).join(",")
      }) ORDER BY m.seq DESC LIMIT 1),0)`,
    );
  }
  return `max(${values.join(",")})`;
}
/** Native has no header-only or activity-sorted endpoint. Release each bounded
 * body page after extracting the newest non-control message's own clock. */
export async function withSessionActivity<
  T extends {
    id: string;
    time: { created: unknown; busy?: unknown; idle?: unknown };
    outcome?: unknown;
  },
>(
  client: V2Client,
  raw: T,
  signal: AbortSignal | undefined,
  lane: NativeReadLane,
): Promise<T & { activity: number; runID?: string; terminalError?: unknown }> {
  let cursor: string | undefined;
  let activity: number | undefined;
  let sawAnyIdle = false;
  type IdleRow = {
    id?: string;
    type: "idle";
    outcome?: unknown;
    time: { created: unknown };
    error?: unknown;
  };
  let pendingIdle: IdleRow | undefined;
  let effectiveIdle: IdleRow | undefined;
  while (true) {
    signal?.throwIfAborted();
    const page = await client.read(
      (api) =>
        api.message.list({
          sessionID: raw.id,
          limit: 20,
          ...(cursor ? { cursor } : { order: "desc" }),
        }, { signal }),
      signal,
      lane,
    );
    for (const row of page.data) {
      if (!effectiveIdle) {
        if (!pendingIdle) {
          if (row.type === "idle") {
            sawAnyIdle = true;
            if (isQualifyingIdleMessage(row)) pendingIdle = row;
          }
        } else if (!NON_WORK_SWITCH_TYPES.includes(row.type)) {
          if (row.type === "idle") {
            pendingIdle = isQualifyingIdleMessage(row) ? row : undefined;
          } else if (isQualifyingIdleMessage(pendingIdle, row.type)) {
            effectiveIdle = pendingIdle;
            pendingIdle = undefined;
          }
        }
      }
      if (activity === undefined && activityKinds.includes(row.type)) {
        activity = Math.max(
          time(row.time.created),
          time(
            "completed" in row.time ? row.time.completed : undefined,
          ),
        );
      }
    }
    if (activity !== undefined && !pendingIdle) {
      return {
        ...applyEffectiveIdle(raw, effectiveIdle, sawAnyIdle),
        activity,
      };
    }
    const next = page.cursor.next ?? undefined;
    if (!page.data.length || !next) {
      if (
        !effectiveIdle && pendingIdle &&
        isQualifyingIdleMessage(pendingIdle, undefined)
      ) {
        effectiveIdle = pendingIdle;
      }
      return {
        ...applyEffectiveIdle(raw, effectiveIdle, sawAnyIdle),
        activity: activity ?? 0,
      };
    }
    if (cursor === next) {
      throw new Error("Native activity cursor did not advance");
    }
    cursor = next;
  }
}
