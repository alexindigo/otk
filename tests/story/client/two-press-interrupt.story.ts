// SPDX-License-Identifier: LGPL-3.0-only
/** Interrupting from the keyboard requires two presses inside one 5-second
 * window on the manual environment. While a reply runs and follow-ups wait in
 * the server outbox, the second press recalls and merges the unstarted
 * follow-ups into the open draft under its own identity, which survives a
 * reload; offline, Stop is refused with "Reconnect to stop".
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - composer/send-stop `composer.stop-running-escape`,
 *   `composer.stop-queued-behind-running`,
 *   `composer.stop-merges-unstarted-queue-into-open-draft`,
 *   `composer.stop-reconnect`: two presses within the window send one
 *   `session.abort`, recover unstarted queued prompts into the open draft
 *   preserving its message ID across reload, never resend recalled IDs, and
 *   refuse Stop offline with "Reconnect to stop".
 * - composer/simultaneous-send-stop
 *   `composer.one-submit-control-queues-and-stops-during-a-reply`: one submit
 *   control shows Stop when empty during a run, flips to Send when a draft is
 *   typed, and double-Escape still interrupts while keeping the draft.
 */
import { assert, assertEquals } from "@std/assert";
import {
  createInterruptConfirmation,
  type Selection,
  sessionKey,
} from "@otk/client";
import type { OutboxItem, OutboxPrompt } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { boundComposer } from "../kit/composer.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const target: Selection = { sidecarId: "local", sessionID: "tstv1-stop" };
const key = sessionKey(target.sidecarId, target.sessionID);

Deno.test("two-press interrupt recalls first, then aborts with no queue, and blocks offline", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: target.sessionID }],
    tasks: { task: [target.sessionID] },
    opened: [target.sessionID],
  });

  const stored = new Map<string, OutboxPrompt>();
  const queuedOrder: string[] = [];
  const withdrawn = new Set<string>();
  const idOf = (params: unknown) => (params as { messageID: string }).messageID;
  host
    .on("session.outbox.enqueue", {
      reply: (call) => {
        const prompt = call.params as OutboxPrompt;
        stored.set(prompt.messageID, prompt);
        if (
          queuedOrder.length < 2 &&
          prompt.parts.some((p) =>
            p.kind === "text" && p.text.startsWith("Queued ")
          )
        ) queuedOrder.push(prompt.messageID);
        return {
          result: {
            messageID: prompt.messageID,
            state: { phase: "admitted" },
          },
        };
      },
    })
    .on("session.abort", { reply: { result: true } })
    .on("session.outbox.stopped", {
      reply: () => ({ result: [...queuedOrder] }),
    })
    .on("session.outbox.input", {
      reply: (call) => ({ result: stored.get(idOf(call.params)) ?? null }),
    })
    .on("session.outbox.recall", {
      reply: (call) => {
        const params = call.params as {
          messageID: string;
          additional?: string[];
        };
        withdrawn.add(params.messageID);
        for (const extra of params.additional ?? []) withdrawn.add(extra);
        return { result: { recalled: true } };
      },
    })
    .on("session.outbox.status", {
      reply: (call) => ({
        result: withdrawn.has(idOf(call.params))
          ? {
            state: { phase: "withdrawn", by: "recall" },
            afterRecall: "story-stop",
          }
          : null,
      }),
    });

  const open = () => clientPage({ environment, host, history });
  let page = open();
  const box = boundComposer(() => page, target);
  const armedStates: boolean[] = [];
  const confirmation = createInterruptConfirmation({
    environment,
    interrupt: () => box.send("interrupt", { stopMode: "recall-first" }),
    armed: (value) => void armedStates.push(value),
  });

  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        action: box.action.state,
        armed: armedStates.at(-1),
        aborts: host.callsTo("session.abort").length,
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const connect = async (socket: number) => {
    await page.start();
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const publishOutbox = (
    ids: readonly string[],
    settled: { messageID: string; state: OutboxItem["state"] }[] = [],
  ) =>
    host.push({
      t: "session.outbox",
      sessionID: target.sessionID,
      items: ids.map((id, index) => ({
        messageID: id,
        createdAt: index + 1,
        parts: stored.get(id)!.parts,
        intent: "queue",
        recallable: true,
        state: { phase: "waiting", reason: "current-reply" },
      })),
      ...(settled.length ? { settled } : {}),
    });

  const firstQueued = "Queued one after Stop";
  const secondQueued = "Queued two after Stop";
  const openDraft = "A newer draft";
  const combined = `${openDraft}\n\n${firstQueued}\n\n${secondQueued}`;
  let q1 = "", q2 = "", openDraftID = "";

  await story("two-press interrupt with queued merge and offline guard", {
    host,
    cleanup: [() => confirmation.dispose(), () => page.close()],
  }, [
    step(
      "session starts running: one control shows Stop when empty",
      async () => {
        await connect(1);
        assert(page.client.navigation.requestOpen(target));
        await wait(() => {
          const { state } = page.client.session;
          return state.selection?.sessionID === target.sessionID &&
            state.continuity === "ready" && !state.loading;
        }, "session ready");
        server.setRunning(target.sessionID, true);
        server.publish();
        await wait(
          () => box.action.state.mode === "stop" && box.action.state.available,
          "Stop face when running and empty",
        );
      },
    ),
    step("one press arms, expires after 5 s, and reset disarms", async () => {
      await confirmation.press();
      assertEquals(armedStates.at(-1), true);
      assertEquals(host.callsTo("session.abort").length, 0);
      environment.advance(5_000);
      assertEquals(armedStates.at(-1), false);
      assertEquals(host.callsTo("session.abort").length, 0);
      // Reset closes the window so the next press only arms again.
      await confirmation.press();
      assertEquals(armedStates.at(-1), true);
      confirmation.reset();
      assertEquals(armedStates.at(-1), false);
      await confirmation.press();
      assertEquals(armedStates.at(-1), true);
      assertEquals(host.callsTo("session.abort").length, 0);
      confirmation.reset();
    }),
    step(
      "queue two prompts, type a newer draft, and double-press recalls without interrupting",
      async () => {
        q1 = box.write(firstQueued);
        assertEquals(box.action.state.mode, "send");
        await outcome(box.send(), "first queued send");
        await wait(
          () => stored.has(q1) && box.held().length === 0,
          "q1 receipt",
        );
        q2 = box.write(secondQueued);
        await outcome(box.send(), "second queued send");
        await wait(
          () => stored.has(q2) && box.held().length === 0,
          "q2 receipt",
        );
        publishOutbox([q1, q2]);
        await wait(
          () => page.client.actions.activity(target).unstarted === 2,
          "two unstarted items",
        );
        openDraftID = box.write(openDraft);
        // Primary face is Send because a draft is typed, yet interrupt works.
        assertEquals(box.action.state.mode, "send");
        assertEquals(box.action.verdict("interrupt").available, true);
        await confirmation.press();
        environment.advance(4_999);
        await outcome(confirmation.press(), "second press recalls");
        assertEquals(armedStates.at(-1), false);
        assertEquals(host.callsTo("session.abort").length, 0);
        assertEquals(page.client.actions.activity(target).running, true);
        assertEquals([...withdrawn], [q1, q2]);
        assertEquals(box.text(), combined);
        assertEquals(
          page.client.drafts.prompts?.draft(key)?.messageID,
          openDraftID,
          "open draft identity survives queue merge",
        );
        publishOutbox([], [
          { messageID: q1, state: { phase: "withdrawn", by: "recall" } },
          { messageID: q2, state: { phase: "withdrawn", by: "recall" } },
        ]);
        await wait(
          () => page.client.actions.activity(target).unstarted === 0,
          "queue recalled",
        );
        await confirmation.press();
        await outcome(confirmation.press(), "next double-press interrupts");
        assertEquals(host.callsTo("session.abort").length, 1);
        assertEquals(host.callsTo("session.abort")[0].params, {
          sessionID: target.sessionID,
          recoverOutbox: true,
        });
        server.setRunning(target.sessionID, false);
        server.publish();
        await wait(
          () => !page.client.actions.activity(target).running,
          "session idle after stop",
        );
      },
    ),
    step(
      "reload keeps the merged draft and sends only under its own ID",
      async () => {
        page.close();
        page = open();
        await connect(2);
        await wait(
          () =>
            page.client.session.state.selection?.sessionID ===
              target.sessionID &&
            page.client.session.state.continuity === "ready" &&
            !page.client.session.state.loading,
          "reloaded session",
        );
        assertEquals(box.text(), combined);
        assertEquals(
          page.client.drafts.prompts?.draft(key)?.messageID,
          openDraftID,
        );
        const before = host.callsTo("session.outbox.enqueue").length;
        await outcome(box.send(), "send combined draft");
        await wait(
          () =>
            host.callsTo("session.outbox.enqueue").length === before + 1 &&
            box.held().every((record) => record.phase === "merged"),
          "combined send receipt",
        );
        const sent = host.callsTo("session.outbox.enqueue").at(-1)!
          .params as OutboxPrompt;
        assertEquals(sent.messageID, openDraftID);
        assertEquals(sent.parts, [{ kind: "text", text: combined }]);
        assertEquals([q1, q2].includes(sent.messageID), false);
      },
    ),
    step(
      "offline while running: Stop is disabled with Reconnect to stop",
      async () => {
        server.setRunning(target.sessionID, true);
        server.publish();
        await wait(() => box.action.state.mode === "stop", "running again");
        host.stopServer();
        await wait(
          () => page.client.sidecars.state.list[0].status === "reconnecting",
          "disconnected",
        );
        assertEquals(box.action.verdict("interrupt"), {
          kind: "stop",
          available: false,
          reason: "Reconnect to stop",
        });
        await confirmation.press();
        await confirmation.press();
        await drain();
        assertEquals(host.callsTo("session.abort").length, 1);
        host.startServer();
        environment.advance(1_000);
        await connect(3);
        await wait(
          () => box.action.verdict("interrupt").available,
          "Stop enabled after reconnect",
        );
      },
    ),
  ]);
});
