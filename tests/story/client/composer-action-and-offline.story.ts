// SPDX-License-Identifier: LGPL-3.0-only
/** One composer action owner drives empty-draft refusal, the Enter-apostrophe
 * delay guard on a manual clock, offline normal-prompt admission with Stop
 * disabled, reconnect delivery once, and Send/Stop face switching while a
 * receipt is held.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - composer/enter-apostrophe `composer.enter-apostrophe-before`, `after`,
 *   `blur`, `normal`: Enter waits 250 ms; an apostrophe within 750 ms before
 *   Enter or within 250 ms after Enter, or a cancelEnter (blur), cancels the
 *   send while keeping the draft; after the window, Enter sends at 250 ms.
 * - composer/composer-action `composer.action-enter` and `composer.action-click`:
 *   an empty draft is refused with "Write a message"; offline normal Send stays
 *   enabled, clears the composer into local custody and sends once on reconnect
 *   while Stop stays disabled with "Reconnect to stop"; while a receipt is held
 *   the primary face shows Stop when empty (Enter neither sends nor stops) and
 *   switches back to Send when a second draft is typed.
 */
import { assert, assertEquals } from "@std/assert";
import type { Selection } from "@otk/client";
import type { OutboxPrompt } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { boundComposer, composerClock } from "../kit/composer.ts";
import { FakeHost, type HostCall } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const target: Selection = { sidecarId: "local", sessionID: "tstv1-action" };
const promptOf = (call: HostCall) => call.params as OutboxPrompt;

Deno.test("composer action enforces empty refusal, apostrophe guard, offline send and face switching", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: target.sessionID }],
    tasks: { task: [target.sessionID] },
    opened: [target.sessionID],
  });
  const receipt = (call: HostCall) => ({
    result: {
      messageID: promptOf(call).messageID,
      state: { phase: "admitted" },
    },
  });
  const heldThird = host.hold("session.outbox.enqueue", {
    match: (params) =>
      (params as OutboxPrompt).parts.some((p) =>
        p.kind === "text" && p.text === "Start held turn after reconnect"
      ),
    times: 1,
    reply: receipt,
  });
  host.on("session.outbox.enqueue", { reply: receipt });

  const page = clientPage({ environment, host, history });
  const box = boundComposer(() => page, target, {
    clock: composerClock(environment),
  });

  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        state: box.action.state,
        refusals: box.refusals,
        held: box.held(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const sends = () => host.callsTo("session.outbox.enqueue");
  const connect = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };

  await story("composer action, apostrophe guard and offline send", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("empty draft refuses with Write a message", async () => {
      await page.start();
      await connect(1);
      assert(page.client.navigation.requestOpen(target));
      await wait(() => {
        const { state } = page.client.session;
        return state.selection?.sessionID === target.sessionID &&
          state.continuity === "ready" && !state.loading;
      }, "session ready");
      assertEquals(box.action.state.available, false);
      assertEquals(box.action.state.reason, "Write a message");
      await outcome(box.send("enter"), "empty enter refusal");
      assertEquals(box.refusals.at(-1), {
        reason: "Write a message",
        source: "enter",
      });
      assertEquals(sends().length, 0);
    }),
    step(
      "apostrophe before, after, and blur cancel Enter; 250 ms sends",
      async () => {
        const text = "Check the composer draft";
        box.write(text);
        // 1. Apostrophe before Enter (500 ms < 750 ms guard): ignored.
        box.action.input("'");
        environment.advance(500);
        await outcome(box.send("enter"), "enter within apostrophe window");
        environment.advance(250);
        await drain();
        assertEquals(sends().length, 0);
        assertEquals(box.text(), text);

        // 2. Past window, Enter then apostrophe within 250 ms: cancelled.
        environment.advance(800);
        const afterWork = box.send("enter");
        environment.advance(100);
        box.action.input("'");
        environment.advance(250);
        await outcome(afterWork, "enter cancelled by later apostrophe");
        assertEquals(sends().length, 0);
        assertEquals(box.text(), text);

        // 3. Past window, Enter then blur (cancelEnter): cancelled.
        environment.advance(800);
        const blurWork = box.send("enter");
        box.action.cancelEnter();
        environment.advance(250);
        await outcome(blurWork, "enter cancelled by blur");
        assertEquals(sends().length, 0);
        assertEquals(box.text(), text);

        // 4. Normal Enter: waits 249 ms without sending, sends at 250 ms.
        const normalWork = box.send("enter");
        environment.advance(249);
        await drain();
        assertEquals(sends().length, 0);
        environment.advance(1);
        await outcome(normalWork, "enter fires at 250 ms");
        await wait(
          () => sends().length === 1 && box.held().length === 0,
          "first send receipt",
        );
        assertEquals(box.text(), "");
      },
    ),
    step(
      "offline: normal Send admits locally and pumps on reconnect; Stop disabled",
      async () => {
        host.stopServer();
        await wait(
          () => page.client.sidecars.state.list[0].status === "reconnecting",
          "offline noticed",
        );
        const offlineID = box.write("Keep this draft while disconnected");
        assertEquals(box.action.state.mode, "send");
        assertEquals(box.action.state.available, true);
        assertEquals(box.action.verdict("interrupt"), {
          kind: "stop",
          available: false,
          reason: "Reconnect to stop",
        });
        await outcome(box.send("button"), "offline send admitted");
        assertEquals(box.text(), "");
        assertEquals(box.held(), [{
          id: offlineID,
          phase: "sending",
          text: "Keep this draft while disconnected",
        }]);
        assertEquals(sends().length, 1);

        host.startServer();
        environment.advance(1_000);
        await connect(2);
        await wait(
          () => sends().length === 2 && box.held().length === 0,
          "offline prompt delivered",
        );
        assertEquals(promptOf(sends()[1]).messageID, offlineID);
      },
    ),
    step(
      "held receipt switches face to Stop when empty and back to Send with a draft",
      async () => {
        box.write("Start held turn after reconnect");
        const third = box.send("button");
        await wait(() => heldThird.started, "third send held at host");
        assertEquals(box.text(), "");
        assertEquals(box.action.state.mode, "stop");
        assertEquals(box.action.state.available, true);
        // Empty Enter during a held send neither sends nor stops.
        await outcome(box.send("enter"), "empty enter during held send");
        assertEquals(sends().length, 3);
        assertEquals(host.callsTo("session.abort").length, 0);
        heldThird.release();
        await outcome(third, "third send settled");
        server.setRunning(target.sessionID, true);
        server.publish();
        await wait(() => box.action.state.mode === "stop", "running Stop face");
        box.write("Second draft while running");
        assertEquals(box.action.state.mode, "send");
        assertEquals(box.action.state.available, true);
        await outcome(box.send("button"), "follow-up queued");
        await wait(
          () => sends().length === 4 && box.held().length === 0,
          "fourth receipt",
        );
        assertEquals(box.text(), "");
        assertEquals(box.action.state.mode, "stop");
        assertEquals(host.callsTo("session.abort").length, 0);
      },
    ),
  ]);
});
