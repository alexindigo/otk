// SPDX-License-Identifier: LGPL-3.0-only
/** The user works on two servers that both have a session of the same name.
 * The second one fails, recovers and is removed; the first never notices.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - transport/server-discovery
 *   `transport.saved-remote-first-contact-failure-recovers-before-receiving-remote-policy`:
 *   a saved server that does not answer at first is reached by a later try.
 * - transport/auth `transport.authenticated-remote`: a prompt for the second
 *   server goes to that server.
 * - transport/capabilities `transport.remove-loading-server`: removing the
 *   shown server while it loads leaves its session, closes its connection and
 *   forgets it; its late replies bring nothing back.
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

const sessionID = "tstv1-shared", late = "tstv1-late";
const here: Selection = { sidecarId: "local", sessionID };
const there: Selection = { sidecarId: "second", sessionID };

Deno.test("a second server fails and is removed on its own", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const first = new FakeHost({ now: environment.now });
  const second = new FakeHost({
    now: environment.now,
    base: "http://second.test",
  });
  environment.areas.localStorage.setItem(
    "otk.sidecars",
    JSON.stringify([{
      id: "second",
      baseUrl: second.base,
      label: "Second",
    }]),
  );
  const serve = (host: FakeHost, directory: string) => {
    host.on("session.outbox.enqueue", {
      reply: (call) => ({
        result: {
          messageID: (call.params as OutboxPrompt).messageID,
          state: { phase: "admitted" },
        },
      }),
    });
    return workspace(host, {
      directory,
      sessions: [{ id: sessionID }, { id: late }],
      tasks: { task: [sessionID, late] },
      opened: [sessionID, late],
    });
  };
  const lateRead = second.hold("session.messages", {
    match: (params) => (params as { sessionID: string }).sessionID === late,
  });
  const servers = {
    local: serve(first, "/project"),
    second: serve(second, "/other"),
  };

  const page = clientPage({
    environment,
    host: first,
    history,
    others: [second],
  });
  const boxes = {
    here: composer(() => page, here),
    there: composer(() => page, there),
  };
  const statuses = () =>
    page.client.sidecars.state.list.map(({ id, status }) => [id, status]);
  const prompts = (host: FakeHost) =>
    host.callsTo("session.outbox.enqueue").map((call: HostCall) =>
      (call.params as OutboxPrompt).messageID
    );
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        statuses: statuses(),
        pane: page.client.navigation.pane(),
        first: first.calls.map(({ method, status }) => [method, status]),
        second: second.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => first.violation() ?? second.violation(),
    });
  const open = async (target: Selection) => {
    page.client.navigation.requestOpen(target);
    await wait(() => {
      const { session } = page.client;
      return session.state.selection?.sidecarId === target.sidecarId &&
        session.state.selection.sessionID === target.sessionID &&
        session.state.continuity === "ready" && !session.state.loading;
    }, `the session on ${target.sidecarId}`);
  };
  const offline: string[] = [];
  let hereID = "";

  await story("a second server on its own", {
    host: first,
    others: [second],
    cleanup: [() => page.close()],
  }, [
    step("the second server does not answer; the first works", async () => {
      second.stopServer();
      await page.start();
      await wait(() => first.connected, "the first server");
      servers.local.baseline();
      await open(here);
      assertEquals(statuses(), [
        ["local", "connected"],
        ["second", "reconnecting"],
      ]);
    }),
    step("a later try reaches it", async () => {
      second.startServer();
      await until(() => second.connected, "the second server", {
        advance: { environment, stepMs: 1_000, maxMs: 60_000 },
        abort: () => second.violation(),
      });
      servers.second.baseline();
      await open(there);
      assertEquals(statuses(), [
        ["local", "connected"],
        ["second", "connected"],
      ]);
    }),
    step("it goes down; two prompts for it wait", async () => {
      second.stopServer();
      await wait(() => statuses()[1][1] === "reconnecting", "its loss");
      for (const text of ["one for the second", "two for the second"]) {
        offline.push(boxes.there.write(text));
        await outcome(boxes.there.send(), "the browser to take the prompt");
      }
      assertEquals(
        boxes.there.held().map(({ id, phase }) => [id, phase]),
        offline.map((id) => [id, "sending"]),
      );
      assertEquals(boxes.here.held(), []);
    }),
    step("the first server keeps working meanwhile", async () => {
      await open(here);
      hereID = boxes.here.write("for the first server");
      await outcome(boxes.here.send(), "the first server to take the prompt");
      await wait(() => boxes.here.held().length === 0, "its receipt");
      assertEquals(prompts(first), [hereID]);
      assertEquals(first.connections.length, 1);
      assertEquals(
        page.client.session.state.content.messages.map(({ id }) => id),
        [hereID],
        "the other server's session of that name is not shown here",
      );
    }),
    step(
      "the second server returns and gets only its own prompts, in order",
      async () => {
        second.startServer();
        const socket = second.connections.length + 1;
        await until(() => second.connected === socket, "the second server", {
          advance: { environment, stepMs: 1_000, maxMs: 60_000 },
          abort: () => second.violation(),
        });
        servers.second.baseline();
        await wait(() => boxes.there.held().length === 0, "its receipts");
        assertEquals(prompts(second), offline);
        assertEquals(prompts(first), [hereID]);
      },
    ),
    step("remove it while one of its sessions loads", async () => {
      page.client.navigation.requestOpen({
        sidecarId: "second",
        sessionID: late,
      });
      await wait(() => lateRead.started, "the read at the second server");
      assertEquals(
        await outcome(
          page.client.navigation.removeServer("second"),
          "the removal",
        ),
        true,
      );
      await drain();
      assertEquals(statuses(), [["local", "connected"]]);
      assertEquals(second.connected, undefined, "its connection is closed");
      assertEquals(
        environment.areas.localStorage.getItem("otk.sidecars"),
        "[]",
      );
    }),
    step("its late reply brings nothing back", async () => {
      const connections = second.connections.length;
      lateRead.release({ result: null });
      environment.advance(30_000);
      await drain();
      assertEquals(second.connections.length, connections);
      assertEquals(page.client.navigation.pane().session, undefined);
      assertEquals(history.location.hash, "");
      assertEquals(statuses(), [["local", "connected"]]);
    }),
  ]);
});
