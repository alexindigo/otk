// SPDX-License-Identifier: LGPL-3.0-only
/** The user adds a session to a task while another page changes the task's
 * members, returns to it without a connection, then closes the task and opens
 * it again. The view shows each choice at once; membership stays the server's.
 *
 * Covers, from the browser specs:
 * - sessions.create-in-task-retains-concurrent-authoritative-membership: one
 *   create for the captured task, the new session shown before any
 *   publication, and no write of the member list.
 * - sessions.navigation-task-offline: the task is selected before its lookup
 *   can be sent, and opens its session once connected.
 * - sessions.task-close-receipt-paints-with-streams-held: the receipt alone
 *   removes the tab and leaves the foreground alone.
 * - sessions.task-close-reopen-background: the tab stays closed after a
 *   reload.
 * - sessions.task-close-reopen-from-tree-and-history (the tree half): opening
 *   the exact session returns its task's tab and no tab of its own. */
import { assert, assertEquals } from "@std/assert";
import { projectTabStrip, type Selection } from "@otk/client";
import type { OutboxPrompt, RpcParams } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { type ClientPage, clientPage } from "../kit/client-page.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const project = { sidecarId: "local", directory: "/project" };
const first = "tstv1-first", kept = "tstv1-kept", added = "tstv1-added";
const other = "tstv1-other", created = "tstv1-created";
const at = (sessionID: string): Selection => ({
  sidecarId: project.sidecarId,
  sessionID,
});
const text = "Start a second session";

Deno.test("a task gains a session, is left offline, closed and opened again", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: project.directory,
    sessions: [first, kept, added, other].map((id) => ({ id })),
    tasks: { Shared: [first, kept], Other: [other] },
    opened: [first, other],
  });
  const creation = host.hold("tasks.createSession", {
    reply: (call) => server.replies.createSession(call, created),
  });
  host.on("session.outbox.enqueue", {
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  let page: ClientPage = clientPage({ environment, host, history });

  const chrome = () => page.client.resources.tabs(project).taskNavigation();
  const crumbs = () =>
    chrome().crumbs.map((crumb) =>
      `${"waiting" in crumb ? "new session" : crumb.key}${
        crumb.current ? " (current)" : ""
      }`
    );
  const tabs = () =>
    projectTabStrip(
      page.client.resources.tabs(project).tabs(),
      page.client.resources.taskActions(project).tabs,
    ).tasks.map(({ id }) => id);
  const selectedTask = () => {
    const follow = page.client.navigation.taskNavigation.follow();
    return follow?.kind === "task" ? follow.taskID : undefined;
  };
  const shown = () => page.client.navigation.pane().session?.sessionID;
  const observe = () => ({
    crumbs: crumbs(),
    tabs: tabs(),
    pane: page.client.navigation.pane(),
    reports: page.reports,
    calls: host.calls.map(({ method, status }) => [method, status]),
  });
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, { observe, abort: () => host.violation() });
  const shows = (id: string) =>
    wait(
      () =>
        shown() === id &&
        page.client.session.state.selection?.sessionID === id &&
        page.client.session.state.continuity === "ready",
      `the pane of ${id}`,
    );
  const connect = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const open = async (id: string) => {
    assert(page.client.navigation.requestOpen(at(id)));
    await shows(id);
  };
  const taskWrites = () =>
    host.calls.map(({ method }) => method).filter((method) =>
      method.startsWith("tasks.") &&
      !["tasks.list", "tasks.destination", "tasks.select"].includes(method)
    );
  let draftID = "", messageID = "";

  await story("add a session, leave offline, close and reopen the task", {
    host,
    revisions: () => page.client.session.state.clock,
    cleanup: [() => page.close()],
  }, [
    step("start a new session in the task", async () => {
      await page.start();
      await connect(1);
      await open(first);
      await page.client.navigation.createDraft();
      const pending = page.client.navigation.pane().waiting;
      assert(pending);
      draftID = pending.id;
      assertEquals(crumbs(), [first, "new session (current)"]);
      const { drafts } = page.client;
      const key = `${project.sidecarId}/${draftID}`;
      drafts.writer(key)((draft) => ({ ...draft, input: text }));
      messageID = drafts.prompts!.draft(key)!.messageID;
      assertEquals(taskWrites(), []);
    }),
    step("send while another page changes the members", async () => {
      const { actions, drafts, navigation } = page.client;
      void navigation.sendDraft(draftID, async (target) => {
        const key = `${target.sidecarId}/${target.sessionID}`;
        const capture = drafts.captureSend(key, drafts.current(key));
        await actions.prompt(
          [{ kind: "text", text }],
          {},
          capture,
          undefined,
          target,
        );
      });
      await wait(() => creation.started, "the create at the server");
      const [call] = host.callsTo("tasks.createSession");
      const params = call.params as RpcParams<"tasks.createSession">;
      assertEquals("taskID" in params && params.taskID, "Shared");
      server.assign("Shared", [kept, added]);
    }),
    step(
      "the receipt shows the new session before any publication",
      async () => {
        creation.release();
        await shows(created);
        assertEquals(crumbs(), [`${created} (current)`]);
        assertEquals(selectedTask(), "Shared");
        await wait(
          () => host.callsTo("session.outbox.enqueue").length,
          "the prompt at the server",
        );
        const sent = host.callsTo("session.outbox.enqueue").map(
          ({ params }) => {
            const prompt = params as OutboxPrompt;
            return [prompt.sessionID, prompt.messageID, prompt.parts];
          },
        );
        assertEquals(sent, [[created, messageID, [{ kind: "text", text }]]]);
      },
    ),
    step("the members stay the other page's, with the new one", async () => {
      await wait(() => server.opened().includes(created), "the Open");
      server.publish();
      await drain();
      assertEquals(server.task("Shared").sessions, [kept, added, created]);
      assertEquals(crumbs(), [`${created} (current)`]);
      assertEquals(tabs(), ["Shared", "Other"]);
      assertEquals(taskWrites(), ["tasks.createSession"]);
    }),
    step("choose the other task without a connection", async () => {
      host.disconnect();
      await wait(
        () => page.client.sidecars.state.list[0].status === "reconnecting",
        "the client to notice the loss",
      );
      const asked = host.calls.length;
      await page.client.navigation.selectTask(project, "Other");
      assertEquals(selectedTask(), "Other");
      assertEquals(shown(), other, "its known session, before any lookup");
      assertEquals(host.calls.length, asked, "nothing can be sent");
    }),
    step("it opens its session once connected", async () => {
      environment.advance(1_000);
      await connect(2);
      await shows(other);
      assertEquals(selectedTask(), "Other");
    }),
    step("close the background task: the receipt removes its tab", async () => {
      const receipt = host.hold("tasks.close", {
        reply: server.replies.closeTask,
      });
      const closing = page.client.resources.taskActions(project).close(
        "Shared",
      );
      await wait(() => receipt.started, "the Close at the server");
      receipt.release();
      await closing;
      assertEquals(tabs(), ["Other"]);
      assertEquals(shown(), other);
    }),
    step("it stays closed after a reload", async () => {
      page.close();
      page = clientPage({ environment, host, history });
      await page.start();
      await connect(3);
      await shows(other);
      assertEquals(tabs(), ["Other"]);
      assertEquals(server.task("Shared").sessions, [kept, added, created]);
    }),
    step("opening its session brings the task back", async () => {
      host.on("tasks.open", { reply: server.replies.openTask });
      await open(created);
      server.publish();
      await drain();
      assertEquals(tabs(), ["Shared", "Other"]);
      assertEquals(selectedTask(), "Shared");
      assertEquals(crumbs(), [`${created} (current)`]);
      assertEquals(page.reports, []);
    }),
  ]);
});
