// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createDrafts } from "../drafts.ts";
import {
  createPromptReloadReconciliation,
  createReloadSends,
} from "../reload-sends.ts";
import type { LocalPromptRecord } from "../prompt-record.ts";
import type { SavedSend } from "../session-delivery.ts";
import { pendingMessage } from "../pending-send.ts";

Deno.test("orphan draft offers survive restore and append only after explicit transfer", () => {
  const source = "removed/opcv2-ses_fixture";
  const destination = "local/opcv2-ses_fixture";
  const initial = createDrafts();
  initial.reconcileSend(source, "orphan", { source: "a removed server" }, {
    ...initial.current(source),
    input: "Keep this draft",
  });
  const after = createDrafts();
  after.restore(initial.snapshot());
  after.writer(destination)((draft) => ({ ...draft, input: "Open draft" }));
  const [offer] = after.orphanRecoveries();
  assertEquals(offer.source, "a removed server");
  assertEquals(after.current(destination).input, "Open draft");
  assertEquals(offer.put?.(destination), true);
  assertEquals(
    after.current(destination).input,
    "Open draft\n\nKeep this draft",
  );
  assertEquals(offer.put?.(destination), false);
  assertEquals(after.orphanRecoveries(), []);
});

Deno.test("discarding a recovered orphan removes its only notice from later checkpoints", () => {
  const source = "removed/opcv2-ses_fixture";
  const drafts = createDrafts();
  drafts.reconcileSend(source, "orphan", { source: "a removed server" }, {
    ...drafts.current(source),
    input: "Discard only on request",
  });
  const [offer] = drafts.orphanRecoveries();
  assertEquals(offer.draft.input, "Discard only on request");
  offer.discard();
  const after = createDrafts();
  after.restore(drafts.snapshot());
  assertEquals(after.orphanRecoveries(), []);
  assertEquals(after.current(source).input, "");
});

const target = { sidecarId: "local", sessionID: "opcv2-ses_test" };
const key = `${target.sidecarId}/${target.sessionID}`;
const missing = "msg_12345678901234567890";
const queued = "msg_12345678901234567891";
const delivered = "msg_12345678901234567892";

Deno.test("offline prompt custody is visible without reinstating delivery authority", () => {
  const row: LocalPromptRecord = {
    messageID: queued,
    session: key,
    content: { input: "Still held", chips: [], mode: "normal" },
    phase: "sending",
  };
  const projected: string[] = [], restored: string[] = [];
  const owner = createPromptReloadReconciliation({
    snapshot: () => [row],
    current: () => row,
    project: (_target, prompt) => projected.push(prompt.messageID),
    orphan() {
      throw new Error("Unreachable is not deleted");
    },
    restore: (_target, prompt) => restored.push(prompt.messageID),
  });
  owner.read();
  owner.reconcile(() => ({ state: "unavailable" }), target.sidecarId);
  assertEquals(projected, [queued]);
  assertEquals(restored, []);
  owner.reconcile(() => ({ state: "settled" }), target.sidecarId);
  assertEquals(restored, [queued]);
  assertEquals([...owner.records()], []);
});

Deno.test("legacy storage parks offline and restores only the checked queued identity", () => {
  const drafts = createDrafts();
  const restored: SavedSend[] = [];
  const owner = createReloadSends({
    drafts,
    snapshot: () => [],
    restore(_, send) {
      restored.push(send);
    },
  });
  const old = {
    id: "unconfirmed",
    messageID: missing,
    phase: "unconfirmed",
    forwarded: true,
    attempted: true,
    prompt: {
      sessionID: target.sessionID,
      mode: "normal",
      parts: [{ kind: "text", text: "Retain this" }],
    },
  } as const;
  const pending: SavedSend = {
    id: "queued",
    messageID: queued,
    phase: "queued",
    forwarded: false,
    attempted: false,
  };
  const committed = { ...pending, id: "delivered", messageID: delivered };
  owner.restore([{ target, sends: [old, pending, committed] }]);
  owner.reconcile(() => ({ state: "unavailable" }), "local");
  assertEquals(owner.snapshot(), [{
    target,
    sends: [old, pending, committed],
  }]);
  assertEquals(restored, []);
  assertEquals(drafts.recoveries(key), []);
  owner.reconcile(
    (probe) => ({
      state: probe.kind === "prompt" && probe.messageID === delivered
        ? "settled"
        : "absent",
    }),
    "local",
  );
  assertEquals(restored, [pending]);
  assertEquals(owner.snapshot(), []);
  assertEquals(
    drafts.recoveries(key).map(({ id, draft }) => [id, draft.input]),
    [[missing, "Retain this"]],
  );
  assertEquals(drafts.reconciledRecoveries(key).map(({ id }) => id), [missing]);
  owner.reconcile(() => ({ state: "absent" }), "local");
  assertEquals(restored, [pending]);
  assertEquals(drafts.recoveries(key).length, 1);
  drafts.recoveries(key)[0].run();
  assertEquals(drafts.current(key).input, "Retain this");
  assertEquals(drafts.recoveries(key), []);
});

Deno.test("a stored capture can be dropped without replacing newer draft input", () => {
  const drafts = createDrafts();
  drafts.writer(key)((draft) => ({ ...draft, input: "New text" }));
  drafts.reconcileSend(key, missing, "settled", {
    ...drafts.current(key),
    input: "Already delivered",
  });
  assertEquals(drafts.current(key).input, "New text");
  assertEquals(drafts.recoveries(key), []);
});

Deno.test("the legacy transcript checkpoint keeps its input offline and recovers it once on exact absence", () => {
  const drafts = createDrafts();
  const owner = createReloadSends({
    drafts,
    snapshot: () => [],
    restore() {
      throw new Error("Must not send");
    },
  });
  const entry = {
    message: pendingMessage(missing, target.sessionID, [{
      kind: "text",
      text: "Original text",
    }]),
    intent: { clientID: crypto.randomUUID(), key: crypto.randomUUID() },
    dispatched: true,
    phase: "pending",
  };
  const saved = [{ target, sends: [entry] }];
  owner.transcripts.restore(saved);
  owner.reconcile(() => ({ state: "unavailable" }), "local");
  assertEquals(owner.transcripts.snapshot(), saved);
  owner.reconcile(
    (probe) => ({ state: probe.kind === "prompt" ? "absent" : "unknown" }),
    "local",
  );
  assertEquals(owner.transcripts.snapshot(), []);
  assertEquals(
    drafts.reconciledRecoveries(key).map(({ draft }) => draft.input),
    ["Original text"],
  );
});
