// SPDX-License-Identifier: LGPL-3.0-only
// @ts-check
import {
  onControlChanged,
  onPromptResolved,
  onReconcile,
  onRunEnded,
  onSessionSettled,
  PING_TEXT,
} from "./logic.js";

/** @typedef {import("./logic.js").BabysitRecord} BabysitRecord */
/** @typedef {import("../../core/plugins/rpc.ts").SessionRecord} SessionRecord */
/** @typedef {import("../../core/plugins/rpc.ts").PluginContext} PluginContext */
/** @typedef {import("./logic.js").Update} Update */

const MAX_CAS_RETRIES = 3;

/** @param {PluginContext} ctx */
export function activate(ctx) {
  /** @param {SessionRecord | null} stored */
  function value(stored) {
    return /** @type {BabysitRecord | null} */ (stored?.value ?? null);
  }

  /**
   * Retry the transform against current state, never overwrite a newer decision.
   * @param {string} sessionID
   * @param {(record: BabysitRecord | null) => Update} transform
   * @returns {Promise<Update | undefined>}
   */
  async function updateRecord(sessionID, transform) {
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const stored = await ctx.sessionData.get(sessionID);
      const result = transform(value(stored));
      if (!result.changed) return result;
      const saved = await ctx.sessionData.set(sessionID, result.next, {
        expectedRevision: stored?.revision ?? 0,
      });
      if (saved.ok) return result;
      if (saved.code !== "conflict") break;
    }
    await ctx.diagnostics.warn("Babysitter state conflict");
  }

  /** @param {string} sessionID @param {BabysitRecord | null} record */
  async function tooltip(sessionID, record) {
    await ctx.controls.setTooltipMeta(
      "babysit",
      sessionID,
      record?.ping ? { lastPingAt: record.ping.at } : null,
    );
  }

  ctx.hooks.on("control.changed", async function controlChanged(event) {
    if (event.controlID !== "babysit") return;
    const result = await updateRecord(event.sessionID, function reset(current) {
      return { next: onControlChanged(current, event), changed: true };
    });
    if (result) {
      await tooltip(event.sessionID, null);
    }
  });

  ctx.hooks.on("session.runEnded", async function runEnded(event) {
    await updateRecord(
      event.sessionID,
      (current) => onRunEnded(current, event),
    );
  });

  ctx.hooks.on("prompt.resolved", async function promptResolved(event) {
    const result = await updateRecord(
      event.sessionID,
      (current) => onPromptResolved(current, event),
    );
    if (result?.changed) {
      await tooltip(event.sessionID, result.next);
    }
  });

  ctx.hooks.on("session.reconcile", async function reconcile(event) {
    const result = await updateRecord(
      event.sessionID,
      (current) => onReconcile(current, event),
    );
    if (result) {
      await tooltip(event.sessionID, event.controlOn ? result.next : null);
    }
  });

  ctx.hooks.on("session.settled", async function sessionSettled(event) {
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const stored = await ctx.sessionData.get(event.sessionID);
      const result = onSessionSettled(value(stored), event);
      const committed = await ctx.actions.commitStopDecision({
        sessionID: event.sessionID,
        occurrenceToken: event.occurrenceToken,
        statePatch: result.next,
        expectedRevision: stored?.revision ?? 0,
        ...(result.shouldPing ? { prompt: { text: PING_TEXT } } : {}),
      });
      if (committed.ok) return;
      if (committed.code === "conflict" && attempt + 1 < MAX_CAS_RETRIES) {
        continue;
      }
      // Stale and other refusals never persist state or retry a fresh decision.
      await ctx.diagnostics.warn(
        `Babysitter decision refused: ${committed.code}`,
      );
      return;
    }
  });
}
