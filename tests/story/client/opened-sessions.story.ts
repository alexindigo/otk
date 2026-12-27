// SPDX-License-Identifier: LGPL-3.0-only
/** The user opens a task's helpers, closes them and closes the task's last
 * session. What the user opened stays in the crumb row until the user closes
 * it, before and after the server confirms, across a reload and a reopen from
 * another page.
 *
 * Covers, from the browser specs:
 * - sessions.opened-helpers-are-ordered-crumbs-until-closed: a crumb appears
 *   and leaves before the receipt; Open order; a reload keeps it; ancestry
 *   order on the selected path; one close request.
 * - sessions.server-reopen-survives-a-lost-close-echo: a helper reopened
 *   elsewhere returns though neither write was echoed.
 * - sessions.D103-close-last-member-keeps-task-home-and-reopens: the task's
 *   home, kept membership and tab, and a reload that opens nothing.
 * - sessions.task-close-before-opened-receipt-draft: the unsent text returns
 *   with the closed session. */
import { assert, assertEquals } from "@std/assert";
import { projectTabStrip, type Selection } from "@otk/client";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { type ClientPage, clientPage } from "../kit/client-page.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const project = { sidecarId: "local", directory: "/project" };
const parent = "tstv1-parent";
const inputs = "tstv1-inputs", outputs = "tstv1-outputs";
const at = (sessionID: string): Selection => ({
  sidecarId: project.sidecarId,
  sessionID,
});
const unsent = "Keep my unsent draft";

Deno.test("opened helpers stay until the user closes them", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: project.directory,
    // Created in the opposite order to the one the user opens them in.
    sessions: [
      { id: parent },
      { id: inputs, parentID: parent },
      { id: outputs, parentID: inputs },
    ],
    tasks: { Review: [parent] },
    opened: [parent],
  });
  let page: ClientPage = clientPage({ environment, host, history });

  const chrome = () => page.client.resources.tabs(project).taskNavigation();
  const crumbs = () =>
    chrome().crumbs.map((crumb) =>
      `${crumb.key}${crumb.current ? " (current)" : ""}`
    );
  const tabs = () =>
    projectTabStrip(
      page.client.resources.tabs(project).tabs(),
      page.client.resources.taskActions(project).tabs,
    ).tasks.map(({ id }) => id);
  const writes = () =>
    host.callsTo("sessions.opened").map(({ params }) => {
      const { sessionID, opened } = params as {
        sessionID: string;
        opened: boolean;
      };
      return `${opened ? "open" : "close"} ${sessionID}`;
    });
  const observe = () => ({
    crumbs: crumbs(),
    pane: page.client.navigation.pane(),
    writes: writes(),
    opened: server.opened(),
    calls: host.calls.map(({ method, status }) => [method, status]),
  });
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, { observe, abort: () => host.violation() });
  const crumbsBecome = async (...expected: string[]) => {
    await wait(
      () => JSON.stringify(crumbs()) === JSON.stringify(expected),
      `the crumbs ${expected.join(", ") || "to be empty"}`,
    );
  };
  const connect = async (socket: number) => {
    await page.start();
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const reload = async (socket: number) => {
    page.close();
    page = clientPage({ environment, host, history });
    await connect(socket);
  };
  const open = (id: string) => {
    assert(page.client.navigation.requestOpen(at(id)));
  };
  const holdOpened = () =>
    host.hold("sessions.opened", { times: 1, reply: server.replies.opened });
  let receipt: ReturnType<typeof holdOpened>;
  /** Open a helper; its write reaches the server and stays unanswered. */
  const openHeld = async (id: string) => {
    receipt = holdOpened();
    open(id);
    await wait(() => receipt.started, `the Open of ${id} at the server`);
  };
  const confirm = async (id: string) => {
    receipt.release();
    await wait(() => server.opened().includes(id), `${id} open`);
    server.publish();
    await drain();
  };
  const close = async (id: string) => {
    assert(await page.client.navigation.close(at(id)));
  };
  const closeHeld = async (id: string) => {
    const gate = holdOpened();
    void page.client.navigation.close(at(id));
    await wait(() => gate.started, `the Close of ${id} at the server`);
    return gate;
  };
  const key = (id: string) => `${project.sidecarId}/${id}`;
  const write = (id: string, input: string) =>
    page.client.drafts.writer(key(id))((draft) => ({ ...draft, input }));
  const input = (id: string) => page.client.drafts.current(key(id)).input;
  const assertTaskHome = () => {
    assertEquals(tabs(), ["Review"]);
    assertEquals(chrome().task?.id, "Review");
    assertEquals(page.client.navigation.pane().session, undefined);
    assert(history.location.hash.startsWith("#project/"));
  };

  await story("open helpers, close them, close the last session", {
    host,
    revisions: () => page.client.session.state.clock,
    cleanup: [() => page.close()],
  }, [
    step("open the parent", async () => {
      await connect(1);
      open(parent);
      await crumbsBecome(`${parent} (current)`);
    }),
    step("a helper is in the row before the server knows", async () => {
      await openHeld(outputs);
      await crumbsBecome(parent, `${outputs} (current)`);
      assertEquals(server.opened(), [parent]);
      open(parent);
      await crumbsBecome(`${parent} (current)`, outputs);
      await confirm(outputs);
    }),
    step("a nested helper's parent joins ahead of its child", async () => {
      await openHeld(inputs);
      open(parent);
      await crumbsBecome(`${parent} (current)`, inputs, outputs);
      await confirm(inputs);
      assertEquals(crumbs(), [`${parent} (current)`, inputs, outputs]);
    }),
    step("a reload keeps the row and opens nothing itself", async () => {
      const before = writes();
      await reload(2);
      await crumbsBecome(`${parent} (current)`, inputs, outputs);
      assertEquals(writes(), before);
    }),
    step(
      "selecting the nested helper keeps the same family order",
      async () => {
        open(outputs);
        await crumbsBecome(parent, inputs, `${outputs} (current)`);
        open(parent);
        await crumbsBecome(`${parent} (current)`, inputs, outputs);
      },
    ),
    step("a closed helper leaves before the server confirms", async () => {
      const closed = await closeHeld(outputs);
      await crumbsBecome(`${parent} (current)`, inputs);
      assertEquals(server.opened(), [parent, outputs, inputs]);
      closed.release();
      await wait(() => !server.opened().includes(outputs), "the Close");
      await drain();
      assertEquals(crumbs(), [`${parent} (current)`, inputs]);
      assertEquals(
        writes().filter((write) => write.startsWith("close")),
        [`close ${outputs}`],
      );
    }),
    step("reopened from another page, it returns", async () => {
      server.setOpened(outputs, true);
      server.publish();
      await crumbsBecome(`${parent} (current)`, inputs, outputs);
    }),
    step("close every session of the task", async () => {
      write(parent, unsent);
      await close(outputs);
      await close(inputs);
      await crumbsBecome(`${parent} (current)`);
      const closed = await closeHeld(parent);
      await crumbsBecome();
      assertTaskHome();
      closed.release();
      await wait(() => !server.opened().length, "the last Close");
    }),
    step("the empty task stays through a reload", async () => {
      const before = writes();
      await reload(3);
      await wait(() => page.client.navigation.pane().project, "the task home");
      assertTaskHome();
      assertEquals(crumbs(), []);
      assertEquals(writes(), before);
      assertEquals(server.task("Review").sessions, [parent]);
    }),
    step("open its session again: the unsent text is there", async () => {
      open(parent);
      await crumbsBecome(`${parent} (current)`);
      await wait(() => server.opened().length === 1, "the Open");
      assertEquals(input(parent), unsent);
      assertEquals(page.reports, []);
    }),
  ]);
});
