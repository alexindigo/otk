// SPDX-License-Identifier: LGPL-3.0-only
/** A conversation cannot be read; the user retries, loses the connection while
 * the retry is on its way, and goes back to another session meanwhile.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - transport/restart-view `transport.latest-view-during-disconnect`: the
 *   session chosen while the page reconnects is the one the server confirms;
 *   until then the page is not connected, and only that session settles.
 * No transport spec asserts the other steps; they protect axiom 10 (loading,
 * empty and failed stay distinct, Retry repeats exactly what failed).
 */
import { assert, assertEquals } from "@std/assert";
import type { Selection } from "@otk/client";
import type { UserMessage } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { clientPage } from "../kit/client-page.ts";
import { FakeHost, hostFailure } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, until } from "../kit/waits.ts";
import { viewEpoch, workspace } from "../kit/workspace.ts";

const target = (sessionID: string): Selection => ({
  sidecarId: "local",
  sessionID,
});
const empty = target("tstv1-empty"), broken = target("tstv1-broken");

Deno.test("a failed read says so and its Retry reads once", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({
    now: environment.now,
    viewAcknowledgements: true,
  });
  const sessions = [empty.sessionID, broken.sessionID];
  const server = workspace(host, {
    directory: "/project",
    sessions: sessions.map((id) => ({ id })),
    tasks: { task: sessions },
    opened: sessions,
  });
  const isBroken = (params: unknown) =>
    (params as { sessionID: string }).sessionID === broken.sessionID;
  const message: UserMessage = {
    id: "msg_kept",
    sessionID: broken.sessionID,
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  host.on("session.messages", {
    match: isBroken,
    times: 1,
    reply: { error: hostFailure("native.refused") },
  });
  const retry = host.hold("session.messages", {
    match: isBroken,
    reply: {
      result: fixturePage(broken.sessionID, [message], undefined, undefined, {
        epoch: "story",
        seq: 1,
      }),
    },
  });

  const page = clientPage({ environment, host, history });
  const { navigation, session, sidecars } = page.client;
  const status = () => sidecars.state.list[0].status;
  /** What the pane says about the conversation it shows. */
  const pane = () => {
    const { selection, loading, continuity, error, content } = session.state;
    return {
      session: selection?.sessionID,
      state: error ? "failed" : loading ? "loading" : continuity,
      messages: content.messages.map(({ id }) => id),
    };
  };
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        status: status(),
        pane: pane(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const welcomed = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const confirmView = () =>
    host.push({ t: "view.ready", epoch: viewEpoch(host)! });
  const reads = () =>
    host.callsTo("session.messages").filter(({ params }) => isBroken(params));
  const settled = (socket: number) =>
    host.frames.flatMap(({ socket: at, frame }) =>
      at === socket && frame.t === "view.settled" ? [frame.sessionID] : []
    );

  await story("a failed read", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("an empty conversation is empty, not loading or failed", async () => {
      await page.start();
      await welcomed(1);
      confirmView();
      navigation.requestOpen(empty);
      await wait(() => pane().session === empty.sessionID, "the empty session");
      await wait(() => pane().state === "ready", "its conversation");
      assertEquals(pane().messages, []);
    }),
    step("a refused read is failed, not empty or loading", async () => {
      navigation.requestOpen(broken);
      await wait(() => pane().state === "failed", "the failure");
      assertEquals(pane(), {
        session: broken.sessionID,
        state: "failed",
        messages: [],
      });
      environment.advance(30_000);
      await drain();
      assertEquals(reads().length, 1, "a refusal is not retried by itself");
      assertEquals(pane().state, "failed");
    }),
    step(
      "Retry reads that conversation once and shows it loading",
      async () => {
        void session.refetch().catch(() => {});
        await wait(() => retry.started, "the second read");
        assertEquals(pane(), {
          session: broken.sessionID,
          state: "loading",
          messages: [],
        });
        assertEquals(reads().length, 2);
      },
    ),
    step("the connection drops; the answer is late", async () => {
      host.disconnect();
      await wait(() => status() === "reconnecting", "the loss");
      retry.release();
      await drain();
      assertEquals(pane().messages, []);
      assert(pane().state !== "failed", "a lost connection is not a refusal");
    }),
    step("the user goes back while the page reconnects", async () => {
      const gate = host.holdNextConnection();
      environment.advance(1_000);
      await wait(() => gate.started, "the next socket");
      navigation.requestOpen(empty);
      await wait(() => pane().session === empty.sessionID, "the empty session");
      gate.release();
      await welcomed(2);
      await drain();
      assertEquals(status(), "reconnecting");
      assertEquals(settled(2), []);
      confirmView();
      await wait(() => status() === "connected", "the confirmed view");
      await wait(() => settled(2).length > 0, "the settled view");
      assertEquals(settled(2), [empty.sessionID]);
      assertEquals(pane(), {
        session: empty.sessionID,
        state: "ready",
        messages: [],
      });
    }),
    step("the conversation is there when the user returns to it", async () => {
      navigation.requestOpen(broken);
      await wait(() => pane().messages.length > 0, "the conversation");
      assertEquals(pane(), {
        session: broken.sessionID,
        state: "ready",
        messages: [message.id],
      });
    }),
  ]);
});
