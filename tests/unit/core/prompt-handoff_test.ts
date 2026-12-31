// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { Call } from "@otk/contract";
import type { ContentSession, OperationContext } from "@otk/protocol";
import { formatSlowHandoffDiagnostic } from "../../../core/features/prompt-ledger/ledger.ts";
import {
  hostedPromptCall,
  parseHandoffTiming,
} from "../../../core/reports/host.ts";

const id = "tstv1-session", messageID = "msg_12345678901234567890";

Deno.test("2.432 slow handoff diagnostic includes each named span and emits nothing at or below threshold", () => {
  const identity = {
    sessionID: id,
    messageID,
    instance: "host",
    generation: "generation",
  };
  const timings = {
    hydrateMs: 1,
    effectWaitMs: 2,
    preflightMs: 3,
    selectionMs: 4,
    provenanceMs: 5,
    postMs: 6,
    totalMs: 1000,
  };
  assertEquals(formatSlowHandoffDiagnostic(identity, timings), undefined);
  assertEquals(
    JSON.parse(
      formatSlowHandoffDiagnostic(identity, { ...timings, totalMs: 1001 })!,
    ),
    {
      report: "slow-prompt-handoff",
      ...identity,
      ...timings,
      totalMs: 1001,
    },
  );
  assertEquals(formatSlowHandoffDiagnostic(identity, timings, 2000), undefined);
  assertEquals(parseHandoffTiming("prompt-handoff:provenanceMs:23.5"), {
    stage: "provenanceMs",
    ms: 23.5,
  });
  for (
    const value of [
      "prompt-handoff:other:2",
      "prompt-handoff:postMs:-1",
      "prompt-handoff:postMs:Infinity",
      "private prompt text",
    ]
  ) {
    assertEquals(parseHandoffTiming(value), undefined);
  }
});

Deno.test("2.432 the host lends a scalar to one fence only and forwards timing without persisting it", async () => {
  const snapshots: (ContentSession | undefined)[] = [],
    timing: unknown[] = [],
    saved: string[] = [];
  const operation: OperationContext = {
    signal: new AbortController().signal,
    key: { key: messageID, clientID: "outbox", window: "outbox" },
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
    progress() {},
    beforePrompt(current) {
      snapshots.push(current);
      return Promise.resolve();
    },
    handoffTiming(stage, ms) {
      timing.push([stage, ms]);
    },
  };
  const base: Call = {
    signal: operation.signal,
    operation: {
      intent: messageID,
      beforeEffect: () => operation.beforeEffect(),
      checkpoint(input) {
        saved.push(input.kind);
        return Promise.resolve();
      },
      progress() {},
      wait: ({ until }) => until,
    },
  };
  const call = hostedPromptCall(base, operation);
  await call.operation!.checkpoint({
    kind: "prompt-preflight",
    data: {
      id,
      workspace: { kind: "directory", path: "/repo" },
      title: "test",
      created: 1,
      updated: 2,
    },
  });
  await call.operation!.beforeEffect();
  await call.operation!.beforeEffect();
  call.operation!.progress({ text: "prompt-handoff:postMs:12" });
  assertEquals(snapshots.map((snapshot) => snapshot?.id), [id, undefined]);
  assertEquals(timing, [["postMs", 12]]);
  assertEquals(saved, []);
  await assertRejects(() =>
    call.operation!.checkpoint({
      kind: "prompt-preflight",
      data: {
        id,
        workspace: { kind: "directory", path: "/repo" },
        title: "test",
        created: 1,
        updated: 2,
        revert: null,
      },
    })
  );
});
