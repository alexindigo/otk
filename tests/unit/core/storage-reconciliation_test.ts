// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import type { StorageProbe } from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import {
  reconcileIntentReceipt,
  reconcileStorageBatch,
  storageProbes,
} from "../../../core/features/storage-reconciliation.ts";

const sessionID = "opcv2-ses_fixture";
const exact = {
  kind: "prompt",
  sessionID,
  messageID: "msg_12345678901234567890",
} as const;

Deno.test("load batch accepts scoped identities, refuses invalid identities and transfers no prompt text", () => {
  assertEquals(storageProbes({ probes: [{ ...exact, text: "draft" }] }), [
    exact,
  ]);
  assertThrows(() => storageProbes({ probes: [{ ...exact, messageID: "" }] }));
  assertThrows(() =>
    storageProbes({ probes: [{ ...exact, sessionID: "unscoped" }] })
  );
});

Deno.test("receipt reconciliation matches the intent, method, and admission, not just the key", () => {
  const window = crypto.randomUUID();
  const probe = {
    kind: "intent" as const,
    method: "session.prompt",
    intent: {
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window,
      origin: "composer" as const,
    },
  };
  const receipt = {
    client_id: probe.intent.clientID,
    intent_key: probe.intent.key,
    method: probe.method,
    window_id: window,
    origin: probe.intent.origin,
    state: "succeeded",
  } as RequestRecord;
  assertEquals(reconcileIntentReceipt(probe, undefined), { state: "absent" });
  assertEquals(reconcileIntentReceipt(probe, receipt), { state: "settled" });
  assertEquals(
    reconcileIntentReceipt(probe, { ...receipt, method: "session.command" }),
    { state: "unknown" },
  );
  assertEquals(
    reconcileIntentReceipt(probe, {
      ...receipt,
      state: "failed",
      error_code: "native.unknown",
    }),
    { state: "unknown" },
  );
  assertEquals(
    reconcileIntentReceipt(probe, { ...receipt, state: "running" }),
    { state: "current" },
  );
});

Deno.test("batch checks a shared session once, tracks exact native absence and prefers outbox custody", async () => {
  const probes: StorageProbe[] = [
    { kind: "session", sessionID },
    exact,
    { ...exact, messageID: "msg_absent" },
    { ...exact, messageID: "msg_offline" },
    { kind: "session", sessionID: "opcv2-ses_deleted" },
  ];
  const checks: string[] = [];
  const sessions: string[] = [];
  assertEquals(
    await reconcileStorageBatch(probes, {
      receipt: () => undefined,
      session(id) {
        sessions.push(id);
        return Promise.resolve(id === sessionID ? "exists" : "orphan");
      },
      outbox: (id) =>
        id.messageID === exact.messageID
          ? { state: { phase: "admitted" } }
          : null,
      prompt({ messageID }) {
        checks.push(messageID);
        return Promise.resolve({
          state: messageID === "msg_absent" ? "absent" : "unavailable",
        });
      },
    }),
    [
      { state: "current" },
      { state: "current", outbox: { state: { phase: "admitted" } } },
      { state: "absent" },
      { state: "unavailable" },
      { state: "orphan" },
    ],
  );
  assertEquals(sessions, [sessionID, "opcv2-ses_deleted"]);
  assertEquals(checks, ["msg_absent", "msg_offline"]);
});

Deno.test("missing input is recoverable only in the original live request window", async () => {
  const live = crypto.randomUUID();
  const expired = crypto.randomUUID();
  const clientID = crypto.randomUUID();
  const probes = [live, expired, undefined].map((window) => ({
    kind: "intent" as const,
    method: "permission.auto",
    intent: { clientID, key: crypto.randomUUID(), window },
  }));
  const evidence = {
    receipt: () => undefined,
    hasLiveWindow: (id: string) => id === live,
    session: () => Promise.resolve("exists" as const),
    outbox: () => null,
    prompt: () => Promise.resolve({ state: "absent" as const }),
  };
  const expected = [
    { state: "absent", inputRequired: true },
    { state: "absent" },
    { state: "absent" },
  ] as const;
  assertEquals<unknown>(
    await reconcileStorageBatch(probes, evidence),
    expected,
  );
});

Deno.test("an accepted tombstone is a deletion, not a missing owner, and stops before any native read", async () => {
  const reads: string[] = [];
  const probes: StorageProbe[] = [
    { kind: "session", sessionID: "opcv2-deleted" },
    {
      kind: "outbox",
      sessionID: "opcv2-deleted",
      messageID: "msg_12345678901234567890",
    },
    { kind: "session", sessionID: "opcv2-gone" },
  ];
  assertEquals(
    await reconcileStorageBatch(probes, {
      receipt: () => undefined,
      session: (id) =>
        Promise.resolve(id === "opcv2-deleted" ? "deleted" : "orphan"),
      outbox: () => {
        reads.push("outbox");
        return null;
      },
      prompt: () => {
        reads.push("prompt");
        return Promise.resolve({ state: "unavailable" });
      },
    }),
    [
      { state: "orphan", tombstone: true },
      { state: "orphan", tombstone: true },
      { state: "orphan" },
    ],
  );
  assertEquals(reads, []);
});
