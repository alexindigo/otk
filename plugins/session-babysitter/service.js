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

/** @param {PluginContext} ctx */
export function activate(ctx) {
  /** @param {SessionRecord | null} stored */
  function value(stored) {
    return /** @type {BabysitRecord | null} */ (stored?.value ?? null);
  }

  /**
   * CAS failure is diagnostic, never permission to overwrite a newer decision.
   * @param {string} sessionID
   * @param {SessionRecord | null} stored
   * @param {BabysitRecord | null} next
   */
  async function save(sessionID, stored, next) {
    const result = await ctx.sessionData.set(sessionID, next, {
      expectedRevision: stored?.revision ?? 0,
    });
    if (!result.ok) await ctx.diagnostics.warn("Babysitter state conflict");
    return result.ok;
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
    const stored = await ctx.sessionData.get(event.sessionID);
    const next = onControlChanged(value(stored), event);
    if (await save(event.sessionID, stored, next)) {
      await tooltip(event.sessionID, null);
    }
  });

  ctx.hooks.on("session.runEnded", async function runEnded(event) {
    const stored = await ctx.sessionData.get(event.sessionID);
    const result = onRunEnded(value(stored), event);
    if (result.changed) await save(event.sessionID, stored, result.next);
  });

  ctx.hooks.on("prompt.resolved", async function promptResolved(event) {
    const stored = await ctx.sessionData.get(event.sessionID);
    const result = onPromptResolved(value(stored), event);
    if (result.changed && await save(event.sessionID, stored, result.next)) {
      await tooltip(event.sessionID, result.next);
    }
  });

  ctx.hooks.on("session.reconcile", async function reconcile(event) {
    const stored = await ctx.sessionData.get(event.sessionID);
    const result = onReconcile(value(stored), event);
    if (!result.changed || await save(event.sessionID, stored, result.next)) {
      await tooltip(event.sessionID, event.controlOn ? result.next : null);
    }
  });

  ctx.hooks.on("session.settled", async function sessionSettled(event) {
    const stored = await ctx.sessionData.get(event.sessionID);
    const result = onSessionSettled(value(stored), event);
    const committed = await ctx.actions.commitStopDecision({
      sessionID: event.sessionID,
      occurrenceToken: event.occurrenceToken,
      statePatch: result.next,
      expectedRevision: stored?.revision ?? 0,
      ...(result.shouldPing ? { prompt: { text: PING_TEXT } } : {}),
    });
    if (!committed.ok) {
      // In particular, stale never persists pendingPing or a handled watermark.
      // No retries: a later live stop/reconcile owns any fresh decision.
      await ctx.diagnostics.warn(
        `Babysitter decision refused: ${committed.code}`,
      );
    }
  });
}
