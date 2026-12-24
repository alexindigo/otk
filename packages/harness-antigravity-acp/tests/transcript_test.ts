// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  PromptPartInput,
  ReportPort,
  SessionsReport,
  StreamID,
  TranscriptReport,
} from "@otk/contract";
import { AdapterFailure } from "../acp.ts";
import { acpActivityFact, promptBlocks, Transcript } from "../transcript.ts";
import { directory, fake, fixture, id, updateText } from "./fixture.ts";
import { wrapTranscriptInvariants } from "./transcript-invariants.ts";

function image(mime: string, dataBase64: string): PromptPartInput {
  return { kind: "file", source: "upload", name: "Example", mime, dataBase64 };
}

Deno.test("ACP accepts only the supported image MIME types and normalizes case and parameters", () => {
  for (const format of ["bmp", "jpeg", "png", "webp"]) {
    assertEquals(
      promptBlocks([
        image(` Image/${format.toUpperCase()} ; charset=binary`, "eA=="),
      ], true),
      [{ type: "image", mimeType: `image/${format}`, data: "eA==" }],
    );
  }
  for (const mime of ["image/gif", "image/svg+xml", "text/plain", ""]) {
    assertEquals(
      assertThrows(
        () => promptBlocks([image(mime, "eA==")], true),
        AdapterFailure,
        "BMP, JPEG, PNG, or WebP",
      ).code,
      "params",
    );
  }
});

Deno.test("ACP uses the exact decoded total for images sharing a 30 MiB budget", () => {
  const bytes = 15 * 1024 * 1024;
  const short = "AAAA".repeat(bytes / 3 - 1) + "AAA=";
  const full = "AAAA".repeat(bytes / 3);
  const png = image("image/png", short);
  const jpeg = image("image/jpeg", full);
  assertEquals(
    promptBlocks([png, jpeg, image("image/bmp", "AA==")], true).length,
    3,
  );
  assertEquals(
    assertThrows(
      () => promptBlocks([png, jpeg, image("image/webp", "AAA=")], true),
      AdapterFailure,
      "30 MiB",
    ).code,
    "params",
  );
  assertEquals(
    assertThrows(
      () => promptBlocks([image("image/png", "A===")], true),
      AdapterFailure,
      "base64",
    ).code,
    "params",
  );
});

Deno.test("Invalid ACP prompt images are rejected before resuming or applying native effects", async () => {
  const peer = fake(false, {
    extraSessions: [{ sessionId: "fixture-session", cwd: directory }],
    beforeRequest(method) {
      if (method === "session/prompt") {
        return Promise.reject(new Error("Invalid image reached ACP"));
      }
      return Promise.resolve();
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    let effects = 0;
    const error = await assertRejects(
      () =>
        f.native.capabilities.prompt!.send!({
          id,
          correlation: "invalid-image",
          parts: [image("image/gif", "eA==")],
        }, {
          signal: new AbortController().signal,
          operation: {
            intent: "prompt",
            beforeEffect() {
              effects++;
              return Promise.resolve();
            },
            checkpoint: () => Promise.resolve(),
            progress() {},
            wait: ({ until }) => until,
          },
        }),
      AdapterFailure,
      "BMP, JPEG, PNG, or WebP",
    );
    assertEquals(error.code, "params");
    assertEquals(effects, 0);
    assertEquals(
      peer.methods.filter((method) =>
        method !== "initialize" && method !== "session/list"
      ),
      [],
    );
  } finally {
    await f.adapter.core.stop();
  }
});

function transcriptFixture(live = true, baseOrder?: number) {
  const reports: TranscriptReport[] = [];
  const sessions: SessionsReport[] = [];
  const stream = "test" as StreamID;
  const report: ReportPort = wrapTranscriptInvariants({
    open: () => ({ stream }),
    close() {},
    status() {},
    sessions: (input) => sessions.push(structuredClone(input)),
    transcript: (input) => reports.push(structuredClone(input)),
    requests() {},
    projects() {},
  });
  const turn = new Transcript(
    id,
    report,
    live ? stream : undefined,
    undefined,
    baseOrder,
  );
  return {
    turn,
    reports,
    sessions,
    close: () => report.close({ stream }),
  };
}

Deno.test("ACP publishes and settles live messages after the known history", () => {
  const { turn, reports, close } = transcriptFixture(true, 42);
  try {
    turn.begin("prompt", [{ type: "text", text: "Continue" }], {}, 100);
    turn.update(updateText("agent_message_chunk", "Reply"), {}, 100);
    turn.end(100);
    assertEquals(turn.snapshot().map(({ sourceOrder }) => sourceOrder), [
      42,
      43,
    ]);
    assertEquals(
      reports.flatMap(({ upsert }) =>
        upsert?.messages?.map(({ sourceOrder }) => sourceOrder) ?? []
      ),
      [42, 43, 43],
    );
  } finally {
    close();
  }
});

Deno.test("ACP assigns order zero to the first decoded user when the base is zero", () => {
  const { turn } = transcriptFixture(false, 0);
  turn.update(updateText("user_message_chunk", "Prompt"), {}, 0);
  turn.update(updateText("agent_message_chunk", "Reply"), {}, 0);
  assertEquals(turn.snapshot().map(({ sourceOrder }) => sourceOrder), [0, 1]);
});

function openTool(turn: Transcript, callID: string, status: string) {
  turn.update(
    {
      sessionUpdate: "tool_call",
      toolCallId: callID,
      status,
      rawInput: { CommandLine: "pwd" },
    },
    {},
    11,
  );
}

Deno.test("Cancelled ACP turns settle every open tool before upserting the terminal message", () => {
  const fixture = transcriptFixture();
  const { turn, reports } = fixture;
  turn.begin("prompt", [], {}, 10);
  turn.update(updateText("agent_message_chunk", "Working"), {}, 11);
  openTool(turn, "pending-tool", "pending");
  openTool(turn, "running-tool", "in_progress");
  openTool(turn, "completed-tool", "completed");
  assertEquals(turn.tool("running-tool")?.command, "pwd");
  const terminalEvents = reports.length;
  turn.end(12, { interrupted: true });
  const emitted = reports.slice(terminalEvents);
  const terminal = emitted.findIndex((report) =>
    report.upsert?.messages?.some((message) => message.terminal)
  );
  assert(terminal >= 0);
  assertEquals(
    emitted.slice(0, terminal).flatMap((report) =>
      (report.upsert?.parts ?? []).map(({ part }) => [
        part.call?.callID,
        part.call?.status,
        part.call?.failure?.message,
      ])
    ),
    [
      ["pending-tool", "error", "Turn did not complete"],
      ["running-tool", "error", "Turn did not complete"],
    ],
  );
  assertEquals(turn.tool("completed-tool")?.status, "completed");
  assertEquals(turn.snapshot().at(-1)?.interrupted, true);
  fixture.close();
});

Deno.test("Clean ACP live turns and replay turns complete open tools", () => {
  for (const live of [true, false]) {
    const fixture = transcriptFixture(live), { turn } = fixture;
    if (live) turn.begin("clean", [], {}, 10);
    else turn.update(updateText("user_message_chunk", "Replay"), {}, 10);
    openTool(turn, "open", "in_progress");
    turn.end();
    assertEquals(turn.snapshot().at(-1)?.parts[0].call?.status, "completed");
    assertEquals(turn.snapshot().at(-1)?.terminal, true);
    fixture.close();
  }
});

Deno.test("ACP usage_update never creates or changes a message", () => {
  const fixture = transcriptFixture(), { turn, reports } = fixture;
  const update = { sessionUpdate: "usage_update", used: 12, size: 100 };
  turn.update(update, {}, 10);
  assertEquals(turn.snapshot(), []);
  assertEquals(reports, []);
  turn.begin("known", [], {}, 11);
  const before = structuredClone(reports);
  turn.update(update, {}, 12);
  assertEquals(reports, before);
  assertEquals(turn.snapshot().map(({ role }) => role), ["user"]);
  turn.end();
  fixture.close();
});

Deno.test("Failed ACP turns emit ended/error activity with or without an assistant reply", () => {
  const failure = { kind: "quota", message: "Quota exhausted" };
  for (const reply of [true, false]) {
    const fixture = transcriptFixture();
    const { turn, sessions } = fixture;
    turn.begin("failed", [], {}, 10);
    if (reply) {
      turn.update(updateText("agent_message_chunk", "First text"), {}, 11);
      openTool(turn, "tool", "in_progress");
      turn.update(updateText("agent_message_chunk", "Second text"), {}, 12);
      assertEquals(turn.lastText(), "First text\nSecond text");
    }
    turn.end(13, { failure, interrupted: true });
    assertEquals(sessions.at(-1)?.activity, [{
      session: id,
      state: "ended",
      outcome: "error",
      cause: failure.message,
      ...(reply ? { reply: "failed:assistant" } : {}),
      at: 13,
      work: { keys: [], fresh: true, items: [] },
      terminal: {
        terminal: 13,
        runID: "failed",
        outcome: "failed",
        origin: "live",
        observedLive: true,
      },
    }]);
    if (reply) {
      const message = turn.snapshot().at(-1);
      assertEquals(message?.error, failure);
      assertEquals(message?.interrupted, false);
      assertEquals(turn.tool("tool")?.failure?.message, failure.message);
    } else {
      assertEquals(turn.snapshot().map(({ role }) => role), ["user"]);
    }
    fixture.close();
  }
});

Deno.test("acpActivityFact emits live origin and confirmed completion only on live clean completion", () => {
  const cleanLive = acpActivityFact({
    session: id,
    state: "ended",
    outcome: "idle",
    runID: "run-1",
    at: 42,
    live: true,
  });
  assertEquals(cleanLive.completion, { pending: [], confirmed: 42 });
  assertEquals(cleanLive.terminal, {
    terminal: 42,
    runID: "run-1",
    outcome: "succeeded",
    origin: "live",
    observedLive: true,
  });

  const republish = acpActivityFact({
    session: id,
    state: "idle",
    terminal: { at: 42, runID: "run-1", outcome: "succeeded" },
  });
  assertEquals(republish.completion, undefined);
  assertEquals(republish.terminal, {
    terminal: 42,
    runID: "run-1",
    outcome: "succeeded",
  });

  const abortedLive = acpActivityFact({
    session: id,
    state: "ended",
    outcome: "aborted",
    runID: "run-2",
    at: 50,
    live: true,
  });
  assertEquals(abortedLive.completion, undefined);
  assertEquals(abortedLive.terminal, {
    terminal: 50,
    runID: "run-2",
    outcome: "interrupted",
    origin: "live",
    observedLive: true,
  });
});

Deno.test("Transcript.end reports whether it emitted the live ended activity edge", () => {
  const silent = transcriptFixture();
  silent.turn.begin("no-reply", [], {}, 10);
  assertEquals(silent.turn.end(11, { failed: true }), false);
  assertEquals(silent.sessions, []);
  silent.close();

  const clean = transcriptFixture();
  clean.turn.begin("clean", [], {}, 10);
  clean.turn.update(updateText("agent_message_chunk", "Done"), {}, 11);
  assertEquals(clean.turn.end(12), true);
  assertEquals(clean.sessions.at(-1)?.activity?.[0].completion, {
    pending: [],
    confirmed: 12,
  });
  assertEquals(clean.sessions.at(-1)?.activity?.[0].terminal?.origin, "live");
  clean.close();
});
