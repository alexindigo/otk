// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { promptParts, registerPrompt, RpcRegistry } from "../../core/mod.ts";
import { mapPromptParts } from "@otk/harness-opencode-v1";
import {
  parsePendingMessageIDs,
  type StopOutboxHooks,
} from "../../core/features/prompt.ts";
import { HarnessError } from "@otk/harness";
import type { WithdrawReceipt } from "@otk/protocol";
import { stub } from "./core/rpc_test.ts";

Deno.test("pending prompt identities are optional, validated and deduplicated", () => {
  const id = "msg_12345678901234567890";
  assertEquals(parsePendingMessageIDs(undefined), undefined);
  assertEquals(parsePendingMessageIDs([]), []);
  assertEquals(parsePendingMessageIDs([id, id]), [id]);
  for (const value of [null, id, [12], ["msg_short"]]) {
    assertThrows(() => parsePendingMessageIDs(value), HarnessError);
  }
});
Deno.test("prompt mapping preserves upload bytes and validates sizes and ranges", async () => {
  const parts = promptParts([{ kind: "text", text: "inspect" }, {
    kind: "file",
    source: "upload",
    name: "image.png",
    mime: "image/png",
    dataBase64: "AQID",
  }, { kind: "agent", name: "explore" }]);
  assertEquals(await mapPromptParts(parts, "/unused"), [{
    type: "text",
    text: "inspect",
  }, {
    type: "file",
    filename: "image.png",
    mime: "image/png",
    url: "data:image/png;base64,AQID",
  }, { type: "agent", name: "explore" }]);
  assertThrows(
    () =>
      promptParts([{
        kind: "file",
        source: "upload",
        name: "large",
        mime: "image/png",
        dataBase64: "AAAA".repeat(Math.ceil(20 * 1024 * 1024 / 3) + 1),
      }]),
    Error,
    "20 MiB",
  );
  assertThrows(
    () =>
      promptParts([{
        kind: "file",
        source: "path",
        path: "x",
        range: { start: 20, end: 10 },
      }]),
    Error,
    "range",
  );
  assertThrows(
    () =>
      promptParts([{
        kind: "file",
        source: "upload",
        name: "x",
        mime: "image/png",
        dataBase64: "invalid",
      }]),
    Error,
    "base64",
  );
});

Deno.test("session.withdraw reports proven receipts to StopOutboxHooks and stays safe without object hooks", async () => {
  const sessionID = "tstv1-withdraw-hook";
  const messageID = "msg_12345678901234567890";
  const receipts: WithdrawReceipt[] = [
    { state: "withdrawn" },
    { state: "absent" },
    { state: "started" },
    { state: "unconfirmed" },
  ];
  for (const receipt of receipts) {
    const recorded: [string, string, WithdrawReceipt][] = [];
    const native = stub({
      prompt: {
        prompt: () => Promise.resolve({ messageID, state: "queued" }),
        abort: () => Promise.resolve(),
        withdraw: () => Promise.resolve(receipt),
      },
    });
    const rpc = new RpcRegistry(native, undefined);
    const hooks: StopOutboxHooks = {
      beginStop() {},
      stopPending: () => Promise.resolve(),
      sweepPendingAfterAbort: () => Promise.resolve(),
      finishStop() {},
      recordNativeWithdrawal(sid, mid, value) {
        recorded.push([sid, mid, value]);
      },
    };
    registerPrompt(rpc, undefined, hooks);
    assertEquals(
      await rpc.dispatch("session.withdraw", { sessionID, messageID }),
      receipt,
    );
    assertEquals(recorded, [[sessionID, messageID, receipt]]);
  }
  for (
    const stopOutbox of [
      undefined,
      () => {},
    ] as const
  ) {
    const native = stub({
      prompt: {
        prompt: () => Promise.resolve({ messageID, state: "queued" }),
        abort: () => Promise.resolve(),
        withdraw: () => Promise.resolve({ state: "withdrawn" }),
      },
    });
    const rpc = new RpcRegistry(native, undefined);
    registerPrompt(rpc, undefined, stopOutbox);
    assertEquals(
      await rpc.dispatch("session.withdraw", { sessionID, messageID }),
      { state: "withdrawn" },
    );
  }
});
