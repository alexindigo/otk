// SPDX-License-Identifier: LGPL-3.0-only
/** OTK restarts under an open page: first the same build, then a new one whose
 * socket stalls, then a newer one the browser does not get at first. The page
 * upgrades itself once per build, with the user's work, and offers Reload when
 * that did not bring the new build.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - transport/server-change `transport.server-change-same-build-restart`:
 *   no notice and no reload after a restart of the same build.
 * - transport/server-change `transport.server-change-healthy-without-welcome`:
 *   a healthy new build upgrades the page once while its socket stalls, and
 *   the draft is there afterwards.
 * - transport/server-change `transport.server-change-new-build-reload`: one
 *   automatic reload per build, then the notice and its Reload; the draft
 *   survives both and the notice ends on the new build.
 * - transport/server-change `transport.server-change-toast Reload retains one
 *   pending send and a newer draft`: a Send whose receipt never came and a
 *   newer draft cross the reload, and the prompt went out once.
 */
import { assertEquals } from "@std/assert";
import { connectionState, type Selection, serverNote } from "@otk/client";
import type {
  OutboxPrompt,
  StorageProbe,
  StorageReconcileState,
} from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { composer } from "../kit/composer.ts";
import { FakeHost } from "../kit/fake-host.ts";
import type { Gate } from "../kit/gate.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const target: Selection = { sidecarId: "local", sessionID: "tstv1-upgrade" };

Deno.test("a restarted or upgraded OTK keeps the user's work", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now, build: "old" });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: target.sessionID }],
    tasks: { task: [target.sessionID] },
    opened: [target.sessionID],
  });
  // OTK takes the prompt, but its receipt never reaches the page.
  const receipt = host.hold("session.outbox.enqueue");
  host.on("storage.reconcile", {
    reply: (call) => ({
      result: (call.params as { probes: StorageProbe[] }).probes.map(
        (probe): StorageReconcileState => {
          if (probe.kind !== "prompt") return { state: "current" };
          const state = { phase: "admitted" } as const;
          return {
            state: "current",
            outbox: {
              state,
              item: {
                messageID: probe.messageID,
                createdAt: 1,
                intent: "queue",
                parts: [{ kind: "text", text: "sent before the upgrade" }],
                state,
              },
            },
          };
        },
      ),
    }),
  });

  const open = (build: string) =>
    clientPage({ environment, host, history, build });
  let page = open("old");
  const box = composer(() => page, target);
  const local = () => page.client.sidecars.state.list[0];
  /** What the page says about its server. */
  const notice = () => {
    const note = serverNote(local(), true);
    return note && {
      title: note.title,
      body: note.body,
      action: note.actions?.[0].label,
    };
  };
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        server: [local().status, local().continuity],
        reloads: page.reloads,
        held: box.held(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const connected = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const shows = () =>
    wait(() => {
      const { session } = page.client;
      return session.state.selection?.sessionID === target.sessionID &&
        session.state.continuity === "ready" && !session.state.loading;
    }, "the session");
  /** The browser reloads the page and gets the assets of `build`. */
  const reload = async (build: string) => {
    page.close();
    page = open(build);
    await page.start();
    await wait(() => host.connected, "the reloaded page's socket");
    server.baseline();
    await shows();
  };
  let sentID = "", draftID = "";
  let stall: Gate | undefined;
  const work = () => [
    { id: sentID, phase: "sending", text: "sent before the upgrade" },
    { id: draftID, phase: "draft", text: "still typing" },
  ];
  /** After the reload: OTK has the prompt, the browser keeps the draft. */
  const assertHandedOver = async () => {
    await wait(() => box.held().length === 1, "OTK's evidence of the prompt");
    assertEquals(box.held(), work().slice(1));
    assertEquals(
      host.callsTo("session.outbox.enqueue").map(({ params }) =>
        (params as OutboxPrompt).messageID
      ),
      [sentID],
      "the prompt went out once",
    );
  };
  const updated = {
    title: "OTK was updated",
    body: "Drafts are kept",
    action: "Reload",
  };

  await story("a restarted or upgraded OTK", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("work in a session", async () => {
      await page.start();
      await connected(1);
      page.client.navigation.requestOpen(target);
      await shows();
      draftID = box.write("still typing");
    }),
    step("OTK restarts with the same build: nothing to tell", async () => {
      host.stopServer();
      await wait(() => local().status === "reconnecting", "the loss");
      assertEquals(notice(), undefined);
      host.startServer();
      environment.advance(1_000);
      await connected(2);
      await wait(() => local().status === "connected", "the restarted OTK");
      assertEquals([notice(), page.reloads], [undefined, 0]);
      assertEquals(box.held(), [
        { id: draftID, phase: "draft", text: "still typing" },
      ]);
    }),
    step("a prompt is on its way when OTK goes down again", async () => {
      sentID = box.write("sent before the upgrade");
      void box.send();
      await wait(() => receipt.started, "the prompt at OTK");
      draftID = box.write("still typing");
      host.stopServer();
      await wait(() => local().status === "reconnecting", "the loss");
      assertEquals(box.held(), work());
    }),
    step("the outage is told once it lasts", async () => {
      assertEquals(notice(), undefined);
      environment.advance(10_000);
      await wait(() => notice(), "the outage notice");
      assertEquals(notice()?.title, "Can't reach OTK");
      assertEquals(notice()?.action, "Check now");
      assertEquals([page.reloads, box.held()], [0, work()]);
    }),
    step(
      "a new build is healthy but its socket stalls: the page reloads itself once",
      async () => {
        stall = host.holdNextConnection();
        host.startServer("new");
        await until(() => page.reloads > 0, "the automatic reload", {
          advance: { environment, stepMs: 1_000, maxMs: 30_000 },
          abort: () => host.violation(),
        });
        environment.advance(30_000);
        await drain();
        assertEquals(page.reloads, 1);
        assertEquals(host.connected, undefined, "health alone was enough");
        assertEquals(box.held(), work());
      },
    ),
    step(
      "the reloaded page runs the new build and has the user's work",
      async () => {
        stall!.release();
        await reload("new");
        assertEquals([notice(), page.reloads], [undefined, 0]);
        await assertHandedOver();
        assertEquals(
          page.client.session.state.content.messages.map(({ id }) => id),
          [sentID],
        );
      },
    ),
    step("the next build is told by its welcome: one more reload", async () => {
      host.stopServer();
      await wait(() => local().status === "reconnecting", "the loss");
      host.startServer("newer");
      environment.advance(1_000);
      await wait(() => page.reloads > 0, "the automatic reload");
      assertEquals(page.reloads, 1);
    }),
    step(
      "the browser still has the previous build: Reload is offered, not taken",
      async () => {
        await reload("new");
        await wait(() => notice(), "the update notice");
        assertEquals(notice(), updated);
        assertEquals(connectionState(local()), "updated");
        environment.advance(30_000);
        await drain();
        assertEquals(page.reloads, 0, "one automatic reload per build");
        await assertHandedOver();
      },
    ),
    step("the user reloads and gets that build", async () => {
      await outcome(
        page.client.sidecars.connection("local").reload(),
        "the Reload",
      );
      assertEquals(page.reloads, 1);
      await reload("newer");
      assertEquals([notice(), page.reloads], [undefined, 0]);
      assertEquals(connectionState(local()), "connected");
      await assertHandedOver();
      assertEquals(page.reports, []);
    }),
  ]);
});
