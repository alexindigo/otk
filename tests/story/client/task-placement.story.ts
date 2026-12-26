// SPDX-License-Identifier: LGPL-3.0-only
/** The user moves a session with its helper to another task, visits both
 * tasks, has a move refused and starts a named task. A session changes tasks
 * only when the user moves it, and every page part agrees where it is.
 *
 * Covers, from the browser specs:
 * - sessions.task-move-receipt-paints-with-streams-held: the receipt alone
 *   moves the root and its helper; the foreground stays.
 * - sessions.discovered-add-and-move-subtree: the moved session opens in its
 *   new task.
 * - sessions.crumb-navigation-preserves-membership-across-tasks-and-refresh:
 *   opening sessions of both tasks, and a reload, write no membership.
 * - sessions.task-create-receipt-before-publication: a named task asks the
 *   server for nothing until its first send; its receipt selects its tab. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { projectTabStrip } from "@otk/client";
import type { OutboxPrompt, RpcParams } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { type ClientPage, clientPage } from "../kit/client-page.ts";
import { FakeHost, hostFailure } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const project = { sidecarId: "local", directory: "/project" };
const root = "tstv1-root", helper = "tstv1-helper";
const foreground = "tstv1-foreground", resident = "tstv1-resident";
const created = "tstv1-created";

Deno.test("a session changes tasks only when the user moves it", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: project.directory,
    sessions: [
      { id: foreground },
      { id: root },
      { id: helper, parentID: root },
      { id: resident },
    ],
    tasks: { Source: [foreground, root], Target: [resident] },
    opened: [foreground, resident],
  });
  let page: ClientPage = clientPage({ environment, host, history });

  const taskOf = (id: string) =>
    page.client.resources.entry(project.sidecarId, id)?.hierarchy?.taskID;
  const tabs = () =>
    projectTabStrip(
      page.client.resources.tabs(project).tabs(),
      page.client.resources.taskActions(project).tabs,
    ).tasks.map(({ id }) => id);
  /** Where the page says it is: selected task, crumb row and pane. */
  const place = () => {
    const { navigation, resources } = page.client;
    const follow = navigation.taskNavigation.follow();
    return {
      task: follow?.kind === "task" ? follow.taskID : undefined,
      current: resources.tabs(project).taskNavigation().crumbs.find((crumb) =>
        crumb.current
      )?.key,
      pane: navigation.pane().session?.sessionID,
    };
  };
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        place: place(),
        tabs: tabs(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const connect = async (socket: number) => {
    await page.start();
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const isAt = async (task: string, sessionID: string) => {
    const expected = { task, current: sessionID, pane: sessionID };
    await wait(
      () => JSON.stringify(place()) === JSON.stringify(expected),
      `${sessionID} in ${task}`,
    );
  };
  const open = (sessionID: string) => {
    assert(
      page.client.navigation.requestOpen({
        sidecarId: project.sidecarId,
        sessionID,
      }),
    );
  };
  const taskWrites = () =>
    host.calls.map(({ method }) => method).filter((method) =>
      method.startsWith("tasks.") &&
      !["tasks.list", "tasks.destination", "tasks.select"].includes(method)
    );
  const move = (sessionID: string, from: string, to: string) =>
    page.client.resources.taskActions(project).move({
      id: from,
      sessionID,
      destination: { kind: "task", id: to },
    });

  await story("move a session, visit both tasks, start a named one", {
    host,
    revisions: () => ({ place: place(), tabs: tabs() }),
    cleanup: [() => page.close()],
  }, [
    step("move a background session with its helper", async () => {
      await connect(1);
      open(foreground);
      await isAt("Source", foreground);
      const receipt = host.hold("tasks.moveSession", {
        times: 1,
        reply: server.replies.moveSession,
      });
      const moving = move(root, "Source", "Target");
      await wait(() => receipt.started, "the move at the server");
      assertEquals([taskOf(root), taskOf(helper)], ["Source", "Source"]);
      receipt.release();
      await moving;
      assertEquals([taskOf(root), taskOf(helper)], ["Target", "Target"]);
      await isAt("Source", foreground);
    }),
    step("opening it shows its new task, before any publication", async () => {
      open(helper);
      await isAt("Target", helper);
      open(root);
      await isAt("Target", root);
    }),
    step("visiting both tasks moves nothing", async () => {
      server.publish();
      open(foreground);
      await isAt("Source", foreground);
      open(helper);
      await isAt("Target", helper);
      page.close();
      page = clientPage({ environment, host, history });
      await connect(2);
      await isAt("Target", helper);
      assertEquals(taskWrites(), ["tasks.moveSession"]);
      assertEquals(server.task("Source").sessions, [foreground]);
      assertEquals(server.task("Target").sessions, [resident, root]);
    }),
    step("a refused move leaves the session where it is", async () => {
      host.on("tasks.moveSession", {
        times: 1,
        reply: { rejected: hostFailure() },
      });
      await assertRejects(() => move(root, "Target", "Source"));
      assertEquals([taskOf(root), taskOf(helper)], ["Target", "Target"]);
      await isAt("Target", helper);
    }),
    step("name a new task: nothing is asked of the server", async () => {
      const { drafts, navigation } = page.client;
      const before = host.calls.length;
      const target = {
        kind: "new-task",
        ...project,
        draftID: crypto.randomUUID(),
        name: "Named",
      } as const;
      navigation.openDraft(target);
      await drain();
      assertEquals(
        navigation.taskNavigation.draftTabs!(project).map(({ name, id }) => [
          name,
          id === navigation.pane().waiting?.id,
        ]),
        [["Named", true]],
      );
      assertEquals(host.calls.length, before);
      drafts.writer(`${project.sidecarId}/${target.draftID}`)((draft) => ({
        ...draft,
        input: "Begin",
      }));
      host.on("tasks.createSession", {
        reply: (call) => server.replies.createSession(call, created),
      });
      const sent: OutboxPrompt["sessionID"][] = [];
      await navigation.sendDraft(target.draftID, ({ sessionID }) => {
        sent.push(sessionID);
        return Promise.resolve();
      });
      assertEquals(sent, [created]);
      const [call] = host.callsTo("tasks.createSession");
      assertEquals(
        (call.params as RpcParams<"tasks.createSession"> & { name?: string })
          .name,
        "Named",
      );
    }),
    step("its receipt selects its tab, before any publication", async () => {
      await isAt("Named", created);
      assertEquals(tabs(), ["Source", "Target", "Named"]);
      assertEquals(
        page.client.navigation.taskNavigation.draftTabs!(project),
        [],
      );
      assertEquals(page.reports, []);
    }),
  ]);
});
