// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import type { PromptPart } from "@otk/protocol";
import {
  type ComposerSubmitFeature,
  type ComposerSubmitPorts,
  type Draft,
  emptyDraft,
  submitComposerDraft,
} from "../mod.ts";

const draft: Draft = { ...emptyDraft(), input: "hello" };
const parts: PromptPart[] = [{ kind: "text", text: "hello" }];
const choices = { agent: "build", selectionEdits: ["agent" as const] };

function fixture(
  features: ComposerSubmitFeature[],
  overrides: Partial<ComposerSubmitPorts> = {},
) {
  const log: string[] = [];
  const sent: unknown[][] = [];
  const failures: unknown[] = [];
  const ports: ComposerSubmitPorts = {
    features,
    capture(value) {
      log.push("capture");
      return { draft: value, promptID: "prompt" };
    },
    serialize() {
      log.push("serialize");
      return parts;
    },
    selection() {
      log.push("selection");
      return {
        input: { agent: "build" },
        selectionEdits: ["agent"],
      } as unknown as ReturnType<ComposerSubmitPorts["selection"]>;
    },
    send(...input) {
      log.push("send");
      sent.push(input);
      return Promise.resolve();
    },
    fail: (cause) => void failures.push(cause),
    ...overrides,
  };
  return {
    log,
    sent,
    failures,
    submit: () => submitComposerDraft(ports, draft, "activation", "steer"),
  };
}
const capture = { draft, promptID: "prompt", activation: "activation" };

Deno.test("the draft is captured, then serialized, then sent as it was", async () => {
  const f = fixture([]);
  await f.submit();
  assertEquals(f.log, ["capture", "serialize", "selection", "send"]);
  assertEquals(f.sent, [[parts, "normal", choices, capture, "steer"]]);
});

Deno.test("a composer that captures nothing sends without a capture", async () => {
  const f = fixture([], { capture: () => undefined });
  await f.submit();
  assertEquals(f.sent, [[parts, "normal", choices, undefined, "steer"]]);
});

Deno.test("the first feature that handles the draft wins and nothing else sends", async () => {
  const calls: unknown[] = [];
  const feature = (name: string, handles: boolean): ComposerSubmitFeature => ({
    submit(...input) {
      calls.push([name, ...input]);
      return Promise.resolve(handles);
    },
    submitted: (value, selection, handled) =>
      void calls.push([name, "submitted", value, selection, handled]),
  });
  const f = fixture([
    {},
    feature("first", false),
    feature("second", true),
    feature("third", true),
  ]);
  await f.submit();
  assertEquals(f.sent, []);
  assertEquals(calls, [
    ["first", draft, parts, choices, capture],
    ["second", draft, parts, choices, capture],
    ["first", "submitted", draft, choices, true],
    ["second", "submitted", draft, choices, true],
    ["third", "submitted", draft, choices, true],
  ]);
});

Deno.test("every follow-up runs after the send, and each failure is reported", async () => {
  const thrown = new Error("thrown"), rejected = new Error("rejected");
  const order: string[] = [];
  const f = fixture([
    {
      submitted() {
        order.push("first");
        throw thrown;
      },
    },
    {
      submitted() {
        order.push("second");
        return Promise.reject(rejected);
      },
    },
    {
      submitted: (_draft, _selection, handled) => void order.push(`${handled}`),
    },
  ], {
    send: () => {
      order.push("send");
      return Promise.resolve();
    },
  });
  await f.submit();
  assertEquals(order, ["send", "first", "second", "false"]);
  assertEquals(f.failures.length, 2);
  assertStrictEquals(f.failures[0], thrown);
  assertStrictEquals(f.failures[1], rejected);
});

Deno.test("a failed send rejects and no feature is told it was sent", async () => {
  const told: string[] = [];
  const submitted = () => void told.push("submitted");
  const failedSend = fixture([{ submitted }], {
    send: () => Promise.reject(new Error("send failed")),
  });
  await assertRejects(failedSend.submit, Error, "send failed");
  const failedFeature = fixture([{
    submit: () => Promise.reject(new Error("feature failed")),
    submitted,
  }]);
  await assertRejects(failedFeature.submit, Error, "feature failed");
  assertEquals(failedFeature.sent, [], "a failed feature is not a fallback");
  const failedCapture = fixture([{ submitted }], {
    capture: () => {
      throw new Error("capture failed");
    },
  });
  await assertRejects(failedCapture.submit, Error, "capture failed");
  assertEquals(told, []);
  assertEquals(
    [failedSend, failedFeature, failedCapture].map((f) => f.failures),
    [[], [], []],
    "the caller reports a rejected send",
  );
});
