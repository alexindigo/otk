// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  BackgroundIndexCapability,
  Context,
  CreateReader,
  MessageFact,
  ReaderHost,
  ReaderScanInput,
  RequestFact,
  SessionFact,
  SessionID,
  TranscriptReport,
} from "../mod.ts";

const session = "tstv1-session" as SessionID;

Deno.test("report facts carry raw text, timing, links and opaque new kinds", function testFacts() {
  const minimal: SessionFact = { id: session };
  const message: MessageFact = {
    id: "m",
    role: "assistant",
    time: { created: 1, firstOutput: 2, lastOutput: 3 },
    parts: [
      { id: "p", kind: "text", text: "**raw**", links: [session] },
      { id: "x", kind: "example.future", ext: { "example.proof": true } },
    ],
  };
  const report: TranscriptReport = {
    session: minimal.id,
    stream: "s1",
    snapshot: { messages: [message] },
    append: [{ message: "m", part: "p", offset: 7, text: "!" }],
  };
  const approval: RequestFact = {
    id: "approval",
    kind: "permission",
    options: [{ id: "yes", kind: "allow_once", label: "Allow once" }],
  };
  assertEquals(report.snapshot?.messages[0]?.parts[0]?.text, "**raw**");
  assertEquals(report.snapshot?.messages[0]?.time.lastOutput, 3);
  assertEquals(report.snapshot?.messages[0]?.parts[0]?.links, [session]);
  assertEquals(report.snapshot?.messages[0]?.parts[1]?.kind, "example.future");
  assertEquals(approval.options?.[0]?.id, "yes");
});

Deno.test("registered reader receives setup and a generation-local host", async function testReader() {
  const reportPort: Context["report"]["open"] = function open(_input) {
    return { stream: "s1" };
  };
  const capability: BackgroundIndexCapability = {
    setup: function setup(_input, _call) {
      return Promise.resolve({ setup: { ready: true } });
    },
  };
  const setup = await capability.setup({}, { signal: AbortSignal.timeout(0) });
  const host = {
    generation: 2,
    report: function report(input) {
      assertEquals(input.cursor, "end");
    },
  } satisfies Pick<ReaderHost, "generation" | "report">;
  const create: CreateReader = function create({ host, setup }) {
    assertEquals(host.generation, 2);
    assertEquals(setup, { ready: true });
    return {
      scan: function scan(input: ReaderScanInput, _call) {
        assertEquals(input.budget.items, 1);
        host.report({ cursor: "end" });
        return Promise.resolve({ cursor: "end", done: true });
      },
      close: function close(_input, _call) {
        return Promise.resolve();
      },
    };
  };
  const reader = create({ host: host as ReaderHost, setup: setup.setup });
  const call = { signal: new AbortController().signal };
  assertEquals(await reader.scan({ budget: { items: 1 } }, call), {
    cursor: "end",
    done: true,
  });
  assertEquals(await reader.close({}, call), undefined);
  assertEquals(reportPort({}), { stream: "s1" });
});
