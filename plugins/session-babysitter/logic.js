// SPDX-License-Identifier: LGPL-3.0-only
// @ts-check

/**
 * @typedef {{ terminal: number, at: number }} Ping
 * @typedef {{
 *   schemaVersion: 1,
 *   controlRevision: number,
 *   enabledAt: number,
 *   handledTerminal: number,
 *   ping?: Ping,
 *   pendingPing?: Ping,
 *   pendingQuietTerminal?: number,
 *   quietTerminal?: number
 * }} BabysitRecord
 * @typedef {import("../../core/plugins/rpc.ts").ControlChangedEvent} ControlChangedEvent
 * @typedef {import("../../core/plugins/rpc.ts").PromptResolvedEvent} PromptResolvedEvent
 * @typedef {import("../../core/plugins/rpc.ts").RunEndedEvent} RunEndedEvent
 * @typedef {import("../../core/plugins/rpc.ts").SettledEvent} SettledEvent
 * @typedef {import("../../core/plugins/rpc.ts").ReconcileEvent} ReconcileEvent
 * @typedef {{ next: BabysitRecord | null, changed: boolean, lastPingAt?: number }} Update
 */

export const PING_TEXT =
  "Are you sure it's time to stop? Should we be working on something instead of completely stopping?";
export const COOLDOWN_MS = 30 * 60 * 1000;

/**
 * @param {BabysitRecord | null} current
 * @param {number} controlRevision
 * @param {number} baselineTerminal
 * @returns {BabysitRecord}
 */
export function ensureRecord(current, controlRevision, baselineTerminal) {
  if (
    !current || current.schemaVersion !== 1 ||
    current.controlRevision !== controlRevision
  ) {
    return {
      schemaVersion: 1,
      controlRevision,
      enabledAt: baselineTerminal,
      handledTerminal: baselineTerminal,
    };
  }
  return current;
}

/**
 * @param {BabysitRecord | null} _current
 * @param {ControlChangedEvent} event
 * @returns {BabysitRecord}
 */
export function onControlChanged(_current, event) {
  return {
    schemaVersion: 1,
    controlRevision: event.controlRevision,
    enabledAt: event.on ? event.baselineTerminal : 0,
    handledTerminal: event.baselineTerminal,
  };
}

/**
 * @param {BabysitRecord | null} record
 * @param {PromptResolvedEvent} event
 * @returns {Update}
 */
export function onPromptResolved(record, event) {
  if (!record?.pendingPing || record.pendingPing.terminal !== event.terminal) {
    return { next: record, changed: false };
  }
  const next = {
    ...record,
    pendingPing: undefined,
    pendingQuietTerminal: undefined,
    handledTerminal: Math.max(record.handledTerminal, event.terminal),
  };
  if (event.state === "delivered" || event.state === "unknown") {
    const at = event.state === "delivered" ? event.at : record.pendingPing.at;
    return {
      next: {
        ...next,
        ping: { terminal: event.terminal, at },
        quietTerminal: record.pendingQuietTerminal !== undefined &&
            record.pendingQuietTerminal > event.terminal
          ? record.pendingQuietTerminal
          : undefined,
      },
      lastPingAt: at,
      changed: true,
    };
  }
  return { next, changed: true };
}

/**
 * @param {BabysitRecord | null} record
 * @param {RunEndedEvent} event
 * @returns {Update}
 */
export function onRunEnded(record, event) {
  if (event.outcome !== "succeeded" && event.outcome !== "interrupted") {
    return { next: record, changed: false };
  }
  if (
    record?.pendingPing && record.pendingQuietTerminal === undefined &&
    event.terminal > record.pendingPing.terminal
  ) {
    return {
      next: { ...record, pendingQuietTerminal: event.terminal },
      changed: true,
    };
  }
  if (
    !record?.ping || record.quietTerminal !== undefined ||
    event.terminal <= record.ping.terminal
  ) return { next: record, changed: false };
  return {
    next: { ...record, quietTerminal: event.terminal },
    changed: true,
  };
}

/**
 * @param {BabysitRecord | null} current
 * @param {SettledEvent} event
 * @returns {{ next: BabysitRecord, shouldPing: boolean }}
 */
export function onSessionSettled(current, event) {
  const record = ensureRecord(
    current,
    event.controlRevision,
    event.baselineTerminal,
  );
  if (
    !event.controlOn || event.outcome !== "succeeded" || record.pendingPing ||
    event.terminal <= Math.max(record.enabledAt, record.handledTerminal)
  ) return { next: record, shouldPing: false };
  if (record.ping) {
    if (event.terminal <= record.ping.terminal) {
      return { next: record, shouldPing: false };
    }
    const quiet = record.quietTerminal;
    if (quiet !== undefined && event.terminal < quiet) {
      return { next: record, shouldPing: false };
    }
    if (
      (quiet === undefined || event.terminal === quiet) &&
      event.at - record.ping.at < COOLDOWN_MS
    ) {
      return {
        next: {
          ...record,
          quietTerminal: quiet ?? event.terminal,
          handledTerminal: event.terminal,
        },
        shouldPing: false,
      };
    }
  }
  return {
    next: {
      ...record,
      pendingPing: { terminal: event.terminal, at: event.at },
      handledTerminal: event.terminal,
    },
    shouldPing: true,
  };
}

/**
 * Recovery only repairs state, never decides a settled occurrence.
 * @param {BabysitRecord | null} current
 * @param {ReconcileEvent} event
 * @returns {Update}
 */
export function onReconcile(current, event) {
  if (!event.controlOn) return { next: current, changed: false };
  let next = ensureRecord(
    current,
    event.controlRevision,
    event.baselineTerminal,
  );
  const handledTerminal = next.handledTerminal;
  let lastPingAt;
  const effect = event.pendingEffect;
  if (effect && effect.state !== "admitted") {
    const resolved = onPromptResolved(next, {
      sessionID: event.sessionID,
      terminal: effect.terminal,
      occurrenceKey: effect.occurrenceKey,
      state: effect.state,
      at: effect.settledAt ?? effect.proposedAt,
    });
    if (resolved.changed) {
      next = /** @type {BabysitRecord} */ (resolved.next);
      lastPingAt = resolved.lastPingAt;
      // Prompt resolution ordinarily watermarks a decision; reconciliation must
      // not consume a queued settled callback on recovery.
      next = { ...next, handledTerminal };
    }
  }
  for (const occurrence of event.recentOccurrences) {
    next = /** @type {BabysitRecord} */ (
      onRunEnded(next, { sessionID: event.sessionID, ...occurrence }).next
    );
  }
  return { next, changed: next !== current, lastPingAt };
}
