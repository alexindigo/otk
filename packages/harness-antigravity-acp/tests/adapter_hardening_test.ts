// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { SessionID, TranscriptReport } from "@otk/contract";
import { AdapterFailure } from "../acp.ts";
import { AntigravityAdapter } from "../adapter.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { directory, fake, fixture, id } from "./fixture.ts";

const call = { signal: new AbortController().signal };

function send(
  adapter: AntigravityAdapter,
  session: SessionID,
  correlation: string,
  text = "No tool",
) {
  return adapter.capabilities.prompt!.send!({
    id: session,
    correlation,
    parts: [{ kind: "text", text }],
  }, call);
}

function terminalMessage(reports: TranscriptReport[], correlation: string) {
  const message = reports.flatMap((report) => report.upsert?.messages ?? [])
    .find((message) =>
      message.id === `${correlation}:assistant` && message.terminal
    );
  assert(message);
  return message;
}

function assertClear(next: TranscriptReport[], previous: number, turn: string) {
  const clearIndex = next.findIndex((report) => report.state?.failure);
  const userIndex = next.findIndex((report) =>
    report.upsert?.messages?.some((message) => message.id === turn)
  );
  assert(clearIndex !== -1 && userIndex > clearIndex);
  assertEquals(next[clearIndex].state?.failure, {
    revision: previous + 1,
    observations: [],
  });
}

Deno.test("ACP reports an auth banner without logging the URL or retiring the peer", async () => {
  const url = "https://example.test/oauth?secret=never-log";
  const peer = fake(false, {
    async beforeRequest(method, _params, server) {
      if (method === "session/list") {
        await server.stray(
          `Open the following link to authenticate the ACP server: ${url}`,
        );
        await server.stray("First unexpected native line");
        await server.stray("Second unexpected native line");
      }
    },
  });
  const f = fixture(peer), { core } = f.adapter;
  await core.start(f.sink);
  try {
    const unavailable = f.states.indexOf("unavailable");
    assert(unavailable >= 0);
    assertEquals(f.problems[unavailable]?.code, "provider-auth");
    assertEquals((await core.createSession({ directory })).id, id);
    assertEquals(peer.pipes(), 1);
    assertEquals(
      f.logs.filter((line) =>
        line === "Ignored non-frame Antigravity ACP output."
      ).length,
      1,
    );
    assert(!f.logs.join("\n").includes(url));
  } finally {
    await core.stop();
  }
});

Deno.test("ACP drops malformed updates while a different session completes a turn", async () => {
  const otherNative = "other";
  const other = ids.encode(otherNative);
  const f = fixture(fake(false, {
    extraSessions: [{ sessionId: otherNative, cwd: directory }],
    async beforeRequest(method, _params, server) {
      if (method !== "session/prompt") return;
      await server.notify(null);
      await server.notify({ update: {} });
      await server.notify({
        sessionId: ids.decode(id),
        update: { sessionUpdate: "config_option_update", configOptions: {} },
      });
    },
  }));
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    assertEquals((await send(f.native, other, "other-turn")).state, "started");
    assertEquals(f.logs.length, 1);
    assert(
      f.reports.some((report) =>
        report.session === other &&
        report.upsert?.messages?.some((message) => message.terminal)
      ),
    );
    assertEquals(
      (await f.native.sessions.get({ id, purpose: "hydrate" }, call)).session
        .selection?.model?.model,
      "fixture-base",
    );
    assert(!f.states.includes("reconnecting"));
  } finally {
    await core.stop();
  }
});

Deno.test("ACP incomplete scans never assert exact absence for a skipped session", async () => {
  const rows = [{ sessionId: "skipped", cwd: "relative" }];
  const missing = ids.encode("skipped");
  const f = fixture(fake(false, { extraSessions: rows })), { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    const read = () =>
      f.native.sessions.get({ id: missing, purpose: "hydrate" }, call);
    const error = await assertRejects(read, AdapterFailure);
    assertEquals([error.code, error.outcome, error.facts], [
      "native.unavailable",
      "unavailable",
      undefined,
    ]);
    const identity = await assertRejects(
      () => f.native.sessions.identities({ ids: [id, missing] }, call),
      AdapterFailure,
    );
    assertEquals([identity.code, identity.facts], [
      "native.unavailable",
      undefined,
    ]);
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );
    rows.length = 0;
    const absent = await assertRejects(read, AdapterFailure);
    assertEquals(absent.facts, { sessionAbsent: true });
    assertEquals(
      await f.native.sessions.identities({ ids: [missing] }, call),
      { items: [] },
    );
  } finally {
    await core.stop();
  }
});

Deno.test("ACP cold calls outlive the light budget while list and config retain it", async () => {
  const requestms = 40;
  const cold = ["initialize", "session/new", "session/load", "session/resume"];
  const delayed: string[] = [];
  const light = Promise.withResolvers<void>();
  let holdLight = false;
  const other = ids.encode("cold-other");
  const f = fixture(
    fake(false, {
      extraSessions: [{ sessionId: ids.decode(other), cwd: directory }],
      extraModels: ["alternate"],
      async beforeRequest(method) {
        if (cold.includes(method)) {
          await new Promise((resolve) => setTimeout(resolve, requestms * 2));
          delayed.push(method);
        }
        if (
          holdLight &&
          (method === "session/list" || method === "session/set_config_option")
        ) await light.promise;
      },
    }),
    undefined,
    undefined,
    { requestms, coldms: 2000 },
  );
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    assertEquals((await send(f.native, other, "cold-turn")).state, "started");
    assertEquals(delayed, [
      "initialize",
      "session/new",
      "initialize",
      "session/load",
      "session/resume",
    ]);
    holdLight = true;
    for (
      const op of [
        () => f.native.sessions.list({}, call),
        () =>
          f.native.capabilities.prompt!.send!({
            id: other,
            correlation: "config",
            parts: [{ kind: "text", text: "No tool" }],
            selection: {
              model: { provider: "antigravity", model: "alternate" },
            },
            selectionEdits: ["model"],
          }, call),
      ]
    ) {
      const error = await assertRejects(op, AdapterFailure);
      assertEquals(error.code, "native.unavailable");
    }
    assertEquals(
      f.reports.filter((report) =>
        report.upsert?.messages?.some((message) => message.id === "config")
      ),
      [],
    );
  } finally {
    light.resolve();
    await core.stop();
  }
});

Deno.test("ACP adapter defaults and legacy constructor request budget", () => {
  const f = fixture(fake(), undefined, undefined, {});
  assertEquals([f.native.requestms, f.native.coldms], [15_000, 90_000]);
  const legacy = new AntigravityAdapter(f.native.context, 2000);
  assertEquals([legacy.requestms, legacy.coldms], [2000, 90_000]);
});

Deno.test("ACP PromptResponse usage reaches the terminal assistant even on cancellation", async () => {
  const usage = {
    inputTokens: 100,
    outputTokens: 50,
    thoughtTokens: 20,
    cachedReadTokens: 400,
  };
  const expected = {
    input: 100,
    output: 30,
    reasoning: 20,
    cache: { read: 400, write: 0 },
  };
  const f = fixture(fake(false, {
    promptResponse: (stopReason) => ({ stopReason, usage }),
  }));
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    core.subscriptions(id, 1);
    assertEquals((await send(f.native, id, "usage-clean")).state, "started");
    assertEquals(terminalMessage(f.reports, "usage-clean").tokens, expected);
    const pending = send(f.native, id, "usage-cancelled", "Wait for cancel");
    await f.observe((op) =>
      op.op === "message.upsert" &&
      op.message.id === "usage-cancelled:assistant"
    );
    await f.native.capabilities.prompt!.abort!({ id }, call);
    assertEquals((await pending).state, "started");
    const cancelled = terminalMessage(f.reports, "usage-cancelled");
    assertEquals(cancelled.tokens, expected);
    assertEquals(cancelled.interrupted, true);
  } finally {
    await core.stop();
  }
});

Deno.test("ACP refusal publishes failure to the transcript, session, message and activity", async () => {
  const f = fixture(fake(false, {
    promptResponse: () => ({ stopReason: "refusal" }),
  }));
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    core.subscriptions(id, 1);
    assertEquals(await send(f.native, id, "refused"), {
      state: "started",
      correlation: "refused",
      message: "refused",
    });
    const failure = f.reports.findLast((report) =>
      report.state?.failure?.observations.length
    )?.state?.failure;
    assert(failure);
    const message = "Antigravity refused the turn because quota is exhausted.";
    assertEquals(failure.observations, [{
      id: `acp:failure:${failure.revision}`,
      source: "event",
      kind: "quota",
      status: 429,
      message,
    }]);
    const session = f.sessionReports.flatMap((report) => report.upsert ?? [])
      .findLast((session) => session.id === id);
    assertEquals(session?.failure, failure);
    const terminal = terminalMessage(f.reports, "refused");
    assertEquals(terminal.error, { kind: "quota", message });
    assertEquals(terminal.interrupted, false);
    const activity = f.sessionReports.flatMap((report) => report.activity ?? [])
      .findLast((activity) => activity.state === "ended");
    assertEquals(activity, {
      session: id,
      state: "ended",
      outcome: "error",
      cause: message,
      reply: "refused:assistant",
      at: 100,
      work: { keys: [], fresh: true, items: [] },
      terminal: {
        terminal: 100,
        runID: "refused",
        outcome: "failed",
        origin: "live",
        observedLive: true,
      },
    });
    assert(
      f.events.some((op) =>
        op.op === "session.error" &&
        op.errorState?.revision === failure.revision
      ),
    );
  } finally {
    await core.stop();
  }
});

Deno.test("ACP clears failure before the next turn at a higher revision across stop/start", async () => {
  let stopReason = "refusal";
  const f = fixture(fake(false, {
    promptResponse: () => ({ stopReason }),
  }));
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    await send(f.native, id, "first-error");
    const first = f.reports.findLast((report) => report.state?.failure)?.state
      ?.failure;
    assert(first?.observations.length);

    stopReason = "end_turn";
    const beforeClear = f.reports.length;
    await send(f.native, id, "first-clear");
    assertClear(f.reports.slice(beforeClear), first.revision, "first-clear");

    stopReason = "refusal";
    await send(f.native, id, "second-error");
    const second = f.reports.findLast((report) => report.state?.failure)?.state
      ?.failure;
    assert(second?.observations.length);
    assertEquals(second.revision, first.revision + 2);
    await core.stop();
    await core.start(f.sink);
    stopReason = "end_turn";
    const beforeRestartClear = f.reports.length;
    await send(f.native, id, "restart-clear");
    assertClear(
      f.reports.slice(beforeRestartClear),
      second.revision,
      "restart-clear",
    );
  } finally {
    await core.stop();
  }
});
