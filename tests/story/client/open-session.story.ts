// SPDX-License-Identifier: LGPL-3.0-only
/** The user opens a session the page has not indexed yet, reads it as it
 * grows, covers it with Settings and opens it again. An Open reports its
 * session shown only once the pane shows it. */
import { assertEquals } from "@std/assert";
import type { Selection } from "@otk/client";
import {
  type IndexEntry,
  projectSessionHierarchy,
  type UserMessage,
} from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { clientPage } from "../kit/client-page.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, until } from "../kit/waits.ts";

const directory = "/project";
const target: Selection = { sidecarId: "local", sessionID: "tstv1-open" };
const { sessionID } = target;
const task = {
  id: "task",
  name: "Task",
  order: 0,
  directory,
  sessions: [sessionID],
};
const row: IndexEntry = {
  id: sessionID,
  directory,
  projectID: "project",
  title: "Open",
  timeCreated: 1,
  timeUpdated: 1,
  archived: false,
  status: "idle",
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
  digest: { state: "ready", revision: 1, turns: {} },
};
const message: UserMessage = {
  id: "msg_live",
  sessionID,
  role: "user",
  time: { created: 1 },
  parts: [],
};

Deno.test("open a session, read it live, and open it again from Settings", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  const destination = host.allowSubscriptions(sessionID)
    .on("session.messages", {
      reply: {
        result: fixturePage(sessionID, [], undefined, undefined, {
          epoch: "story",
          seq: 0,
        }),
      },
    })
    // Bookkeeping the journey does not assert.
    .on("tasks.list", { reply: { result: [task] } })
    .on("layout.location", { reply: { result: {} } })
    .on("projects.visit", { reply: { result: null } })
    .on("sessions.opened", { reply: { result: true } })
    .on("sessions.seen", { reply: { result: 0 } })
    .hold("tasks.destination", {
      reply: {
        result: {
          directory,
          hierarchy: projectSessionHierarchy([row], [task]).get(sessionID),
          task,
        },
      },
    });
  const page = clientPage({ environment, host, history: manualHistory() });
  const { navigation, session } = page.client;
  const events: string[] = [];
  /** What the screen shows when an Open reports its session shown. */
  const shown = () =>
    navigation.state.settings ? "settings" : navigation.pane().session
      ?.sessionID ?? "no session";
  const open = () =>
    void navigation.openSessionInTask(
      target,
      () => events.push(`published over ${shown()}`),
    ).then((result) => events.push(`opened ${String(result)}`));
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        events,
        pane: navigation.pane(),
        continuity: session.state.continuity,
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });

  await story("open, read live, reopen from Settings", {
    host,
    revisions: () => session.state.clock,
    cleanup: [() => page.close()],
  }, [
    step("open while the server still looks for the session", async () => {
      await page.start();
      await wait(() => host.connected, "the page's connection");
      open();
      await wait(() => destination.started, "the lookup at the host");
      await drain();
      assertEquals(events, [], "nothing is shown yet");
    }),
    step("the pane shows it, then the Open reports it", async () => {
      destination.release();
      await wait(() => events.length === 2, "the Open's outcome");
      assertEquals(events, [`published over ${sessionID}`, "opened true"]);
      await wait(
        () => session.state.continuity === "ready" && !session.state.loading,
        "the transcript",
      );
    }),
    step("a new message arrives in the open session", async () => {
      host.publish(sessionID, {
        t: "content",
        sessionID,
        clock: { epoch: "story", seq: 1 },
        event: { op: "message.upsert", message },
      });
      await wait(
        () => session.state.content.messages.length === 1,
        "the live message",
      );
      assertEquals(session.state.content.messages[0].id, message.id);
    }),
    step("open it again over Settings", async () => {
      events.length = 0;
      navigation.showSettings();
      await drain();
      assertEquals(shown(), "settings");
      open();
      await wait(() => events.length === 2, "the second Open's outcome");
      assertEquals(events, [`published over ${sessionID}`, "opened true"]);
      assertEquals(page.reports, []);
    }),
  ]);
});
