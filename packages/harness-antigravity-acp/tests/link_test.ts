// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { AdapterFailure, object } from "../acp.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { AcpError } from "../rpc.ts";
import { directory } from "./fixture.ts";
import {
  call,
  scriptedAgent,
  scriptedHarness,
  scriptedID,
  scriptedOther,
} from "./agent-script.ts";

function send(
  f: ReturnType<typeof scriptedHarness>,
  id: SessionID,
  correlation: string,
) {
  return f.prompt.send!({
    id,
    correlation,
    parts: [{ kind: "text", text: "Test relay" }],
  }, call);
}

Deno.test("ACP process exit retires both open sessions and relaunches on the same stream", async () => {
  const release = Promise.withResolvers<void>();
  const initializing = Promise.withResolvers<void>();
  const initialize = Promise.withResolvers<void>();
  const agent = scriptedAgent({
    async request(frame, connection) {
      if (frame.pipe === 2 && frame.method === "initialize") {
        initializing.resolve();
        await initialize.promise;
      }
      if (frame.pipe !== 1 || frame.method !== "session/prompt") return;
      const sessionId = String(object(frame.params)?.sessionId);
      await connection.update(ids.encode(sessionId), {
        sessionUpdate: "tool_call",
        toolCallId: "open-tool",
        title: "Open tool",
        status: "in_progress",
      });
      if (ids.encode(sessionId) === scriptedOther) {
        void connection.ask({
          sessionId,
          toolCall: { toolCallId: "open-tool" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        }).catch(() => {});
      }
      await release.promise;
    },
  });
  const f = scriptedHarness(agent);
  await f.start();
  const fresh = await f.native.capabilities["sessions.create"]!.create!(
    {
      idempotencyKey: "fresh-session",
      workspace: { kind: "directory", path: directory },
    },
    call,
  );
  const old = [
    send(f, scriptedID, "old"),
    send(f, scriptedOther, "other-old"),
  ];
  const oldSettled = Promise.allSettled(old);
  try {
    await f.waitFor((event) =>
      event.kind === "requests" && !!event.value.upsert?.length
    );
    await f.waitFor((event) =>
      event.kind === "transcript" && event.value.session === scriptedID &&
      !!event.value.upsert?.parts?.length
    );
    await agent.connections[0].close();
    await initializing.promise;
    assertEquals((await oldSettled).map(({ status }) => status), [
      "rejected",
      "rejected",
    ]);
    const unavailable = await assertRejects(
      () => f.native.sessions.get({ id: scriptedID, purpose: "hydrate" }, call),
      AdapterFailure,
    );
    assertEquals(unavailable.code, "native.unavailable");
    for (const id of [scriptedID, scriptedOther]) {
      assert(
        f.observed.some((event) =>
          event.kind === "transcript" && event.value.session === id &&
          !!event.value.state?.failure?.observations.length
        ),
      );
      const failedTerminals = f.observed.flatMap((event) =>
        event.kind === "sessions" ? event.value.activity ?? [] : []
      ).filter((fact) =>
        fact.session === id && fact.terminal?.outcome === "failed"
      );
      assertEquals(failedTerminals.length, 1);
      assertEquals(failedTerminals[0].state, "ended");
      assertEquals(failedTerminals[0].terminal?.origin, "live");
      assert(
        !f.observed.some((event) =>
          event.kind === "sessions" &&
          event.value.upsert?.some((row) =>
            row.id === id && row.activity?.terminal?.outcome === "failed"
          )
        ),
      );
      assert(
        f.observed.some((event) =>
          event.kind === "transcript" && event.value.session === id &&
          event.value.upsert?.parts?.some(({ part }) =>
            part.kind === "tool" && part.call?.status === "error"
          )
        ),
      );
    }
    assert(
      f.observed.some((event) =>
        event.kind === "sessions" &&
        event.value.remove?.includes(fresh.session.id)
      ),
    );
    assert(
      f.observed.some((event) =>
        event.kind === "requests" && !!event.value.remove?.length
      ),
    );
    const next = send(f, scriptedOther, "next");
    initialize.resolve();
    assertEquals((await next).state, "started");
    assertEquals(agent.pipes(), 2);
    assert(
      agent.frames.some(({ method, pipe }) =>
        method === "session/resume" && pipe === 2
      ),
    );
    assertEquals(f.observed.filter(({ kind }) => kind === "open").length, 1);
    assertEquals(f.observed.filter(({ kind }) => kind === "close").length, 0);
    assert(
      !f.observed.some((event) =>
        event.kind === "status" && event.value.state === "reconnecting"
      ),
    );
    assertEquals(
      f.observed.filter((event) =>
        event.kind === "status" && event.value.state === "connected"
      ).length,
      2,
    );
    for (const id of [scriptedID, scriptedOther]) {
      assert(
        f.observed.some((event) =>
          event.kind === "transcript" && event.value.session === id &&
          !!event.value.invalid
        ),
      );
    }
  } finally {
    release.resolve();
    initialize.resolve();
    await f.native.stop();
    await oldSettled;
  }
});

Deno.test("ACP reports unavailable after three failed replacement launches", async () => {
  const agent = scriptedAgent({
    request(frame) {
      if (frame.pipe > 1 && frame.method === "initialize") {
        return Promise.reject(new AcpError(-32603));
      }
      return Promise.resolve(undefined);
    },
  });
  const f = scriptedHarness(agent);
  await f.start();
  try {
    await agent.connections[0].close();
    await f.waitFor((event) =>
      event.kind === "status" && event.value.state === "unavailable"
    );
    const unavailable = f.observed.findLast((event) =>
      event.kind === "status" && event.value.state === "unavailable"
    );
    assert(unavailable?.kind === "status");
    assertEquals(unavailable.value.problem?.outcome, "unavailable");
    assertEquals(unavailable.value.problem?.code, "native.unavailable");
    assert(
      !f.observed.some((event) =>
        event.kind === "status" && event.value.state === "reconnecting"
      ),
    );
    assertEquals(agent.pipes(), 4);
    assertEquals(agent.stopped, [1, 2, 3, 4]);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP recycle clears snapshotted history so hold re-snapshots after replacement", async () => {
  const agent = scriptedAgent({ load: true, resume: false });
  const f = scriptedHarness(agent);
  await f.start();
  try {
    await f.native.capabilities["sessions.live"]!.hold!(
      { ids: [scriptedID] },
      call,
    );
    const snapshots = () =>
      f.observed.filter((event) =>
        event.kind === "transcript" && event.value.session === scriptedID &&
        !!event.value.snapshot
      ).length;
    assertEquals(snapshots(), 1);

    await agent.connections[0].close();
    await f.waitFor((event) =>
      event.kind === "status" &&
      event.value.state === "connected" &&
      f.observed.filter((entry) =>
          entry.kind === "status" && entry.value.state === "connected"
        ).length === 2
    );
    assert(
      f.observed.some((event) =>
        event.kind === "transcript" && event.value.session === scriptedID &&
        !!event.value.invalid
      ),
    );

    await f.native.capabilities["sessions.live"]!.hold!(
      { ids: [scriptedID] },
      call,
    );
    assertEquals(snapshots(), 2);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP stopping during recycle terminates the replacement without starting another", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const agent = scriptedAgent({
    async request(frame) {
      if (frame.pipe > 1 && frame.method === "initialize") {
        entered.resolve();
        await release.promise;
      }
    },
  });
  const f = scriptedHarness(agent);
  await f.start();
  try {
    await agent.connections[0].close();
    await entered.promise;
    await f.native.stop();
    assertEquals(agent.pipes(), 2);
    assertEquals(agent.stopped, [1, 2]);
    assertEquals(f.observed.filter(({ kind }) => kind === "close").length, 1);
  } finally {
    release.resolve();
    await f.native.stop();
  }
});
