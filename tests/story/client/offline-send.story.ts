// SPDX-License-Identifier: LGPL-3.0-only
/** The user keeps writing and sending while OTK is down, reloads the page, and
 * OTK comes back as a new process that loses the connection once more.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - transport/parked-send `transport.reconnect-settles-a-send-with-held-forward-check`:
 *   a Send stays shown with its identity through a lost connection, reaches
 *   OTK as one enqueue with one result, and leaves the composer empty. The
 *   spec cuts OTK from the native server; this story cuts the page from OTK.
 * - transport/request-window
 *   `composer.pending-read-restarts-with-fresh-window-before-send-without-tab-reload`:
 *   a Send whose reply was lost with the connection is settled under its own
 *   identity and never enqueued again, without a page reload. The renewed
 *   request window stays with the spec.
 */
import { assertEquals } from "@std/assert";
import type { Selection } from "@otk/client";
import type { OutboxPrompt } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { composer } from "../kit/composer.ts";
import { FakeHost, type HostCall } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const target: Selection = { sidecarId: "local", sessionID: "tstv1-offline" };
const promptOf = (call: HostCall) => call.params as OutboxPrompt;

Deno.test("prompts sent while OTK is down are kept and sent once", async () => {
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
  const secondReply = host.hold("session.outbox.enqueue", {
    match: (params) => (params as OutboxPrompt).messageID === ids.second,
    reply: receipt,
  });
  host.on("session.outbox.enqueue", { reply: receipt });
  // OTK never saw these prompts: that is what its evidence says.
  host.on("storage.reconcile", {
    reply: (call) => ({
      result: (call.params as { probes: unknown[] }).probes.map(() => ({
        state: "absent",
      })),
    }),
  });

  const open = () => clientPage({ environment, host, history });
  let page = open();
  const box = composer(() => page, target);
  const ids = { first: "", second: "", draft: "" };
  const status = () => page.client.sidecars.state.list[0].status;
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        status: status(),
        held: box.held(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const sendKind = async () =>
    (await outcome(box.send(), "the browser to take the prompt")).kind;
  const connected = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const shown = () =>
    page.client.session.state.content.messages.map(({ id }) => id);
  const sent = () => host.callsTo("session.outbox.enqueue");
  const draft = () => ({ id: ids.draft, phase: "draft", text: "still typing" });

  await story("prompts sent while OTK is down", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("open the session", async () => {
      await page.start();
      await connected(1);
      page.client.navigation.requestOpen(target);
      await wait(() => {
        const { session } = page.client;
        return session.state.selection?.sessionID === target.sessionID &&
          session.state.continuity === "ready" && !session.state.loading;
      }, "the session");
    }),
    step("OTK goes down; send two prompts and type a third", async () => {
      host.stopServer();
      await wait(() => status() === "reconnecting", "the loss to be noticed");
      ids.first = box.write("first, while offline");
      assertEquals(await sendKind(), "accepted");
      ids.second = box.write("second, while offline");
      assertEquals(await sendKind(), "accepted");
      ids.draft = box.write("still typing");
      assertEquals(new Set(Object.values(ids)).size, 3);
      assertEquals(shown(), [ids.first, ids.second]);
      assertEquals(box.held(), [
        { id: ids.first, phase: "sending", text: "first, while offline" },
        { id: ids.second, phase: "sending", text: "second, while offline" },
        draft(),
      ]);
      assertEquals(sent(), []);
      assertEquals(page.reports, []);
    }),
    step("reload the page while OTK is still down", async () => {
      page.close();
      page = open();
      await page.start();
      await wait(() => status() === "reconnecting", "the new page's attempt");
      assertEquals(box.held(), [
        { id: ids.first, phase: "sending", text: "first, while offline" },
        { id: ids.second, phase: "sending", text: "second, while offline" },
        draft(),
      ]);
      assertEquals(sent(), []);
    }),
    step("OTK is back: each prompt goes out once, in order", async () => {
      host.startServer();
      environment.advance(1_000);
      await connected(2);
      await wait(() => secondReply.started, "the second prompt at OTK");
      await wait(() => shown().length === 2, "both prompts on the new page");
      assertEquals(shown(), [ids.first, ids.second]);
      await wait(() => box.held().length === 2, "the first receipt");
      assertEquals(
        sent().map((call) => [promptOf(call).messageID, promptOf(call).parts]),
        [
          [ids.first, [{ kind: "text", text: "first, while offline" }]],
          [ids.second, [{ kind: "text", text: "second, while offline" }]],
        ],
      );
      assertEquals(box.held(), [
        { id: ids.second, phase: "sending", text: "second, while offline" },
        draft(),
      ]);
    }),
    step("the connection drops before the second receipt", async () => {
      host.disconnect();
      await wait(() => status() === "reconnecting", "the second loss");
      secondReply.release();
      await drain();
      assertEquals(box.held().map(({ id }) => id), [ids.second, ids.draft]);
      assertEquals(shown(), [ids.first, ids.second]);
    }),
    step(
      "the receipt arrives after reconnecting; nothing is resent",
      async () => {
        environment.advance(1_000);
        await connected(3);
        await wait(() => box.held().length === 1, "the second receipt");
        assertEquals(sent().length, 2);
        assertEquals(sent().map(({ deliveries }) => deliveries), [1, 1]);
        assertEquals(box.held(), [draft()]);
        assertEquals(shown(), [ids.first, ids.second]);
        assertEquals(page.reports, []);
        assertEquals(page.reloads, 0);
      },
    ),
  ]);
});
