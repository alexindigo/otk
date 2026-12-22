// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { joined } from "../work.ts";
import { directory, fake, fixture, id } from "./fixture.ts";

const call = { signal: new AbortController().signal };

Deno.test("joined leaves the owner and other waiters running after caller cancellation", async () => {
  const work = Promise.withResolvers<string>();
  const controller = new AbortController();
  const first = joined(work.promise, controller.signal);
  const second = joined(work.promise);
  controller.abort();
  await assertRejects(() => first, DOMException);
  work.resolve("completed");
  assertEquals(await second, "completed");
  await assertRejects(
    () => joined(work.promise, controller.signal),
    DOMException,
  );
});

Deno.test("ACP cancelling a hold during resume leaves the concurrent prompt running", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const peer = fake(false, {
    extraSessions: [{ sessionId: "fixture-session", cwd: directory }],
    async beforeRequest(method) {
      if (method === "session/resume") {
        entered.resolve();
        await resume.promise;
      }
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  const prompt = f.native.capabilities.prompt!.send!({
    id,
    correlation: "resume-turn",
    parts: [{ kind: "text", text: "No tool" }],
  }, call);
  try {
    await entered.promise;
    const controller = new AbortController();
    const reports = f.sessionReports.length;
    const hold = f.native.capabilities["sessions.live"]!.hold!(
      { ids: [id] },
      { signal: controller.signal },
    );
    const rejected = assertRejects(() => hold, DOMException);
    await f.waitFor(() => f.sessionReports.length > reports);
    controller.abort();
    await rejected;
    resume.resolve();
    assertEquals((await prompt).state, "started");
    assertEquals(
      peer.methods.filter((method) => method === "session/resume").length,
      1,
    );
  } finally {
    resume.resolve();
    await prompt.catch(() => {});
    await f.adapter.core.stop();
  }
});

Deno.test("ACP aborting the first snapshot waiter leaves the other waiter succeeding", async () => {
  const entered = Promise.withResolvers<void>();
  const snapshot = Promise.withResolvers<void>();
  const peer = fake(false, {
    extraSessions: [{ sessionId: "fixture-session", cwd: directory }],
    async beforeRequest(method) {
      if (method === "session/load") {
        entered.resolve();
        await snapshot.promise;
      }
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  const live = f.native.capabilities["sessions.live"]!;
  const controller = new AbortController();
  const first = live.hold!({ ids: [id] }, { signal: controller.signal });
  try {
    await entered.promise;
    const second = live.hold!({ ids: [id] }, call);
    void second.catch(() => {});
    controller.abort();
    await assertRejects(() => first, DOMException);
    snapshot.resolve();
    assertEquals(await second, {});
    assertEquals(
      peer.methods.filter((method) => method === "session/load").length,
      1,
    );
    assertEquals(f.reports.filter((report) => report.snapshot).length, 1);
  } finally {
    snapshot.resolve();
    await f.adapter.core.stop();
  }
});
