// SPDX-License-Identifier: LGPL-3.0-only
/** Two sessions finish while the user is away from the page. Coming back is
 * seeing the open one, exactly once; the other keeps saying so until the user
 * opens it, whatever else happens to the page.
 *
 * Covers, from the browser specs:
 * - attention.finish-while-away-is-seen-once-when-the-user-returns: the
 *   lamps, and when and with what token a finish is reported as seen.
 * - attention.settlement-notifies-once-and-retracts-when-work-restarts: one
 *   alert per finish, taken back when work restarts.
 * - attention.unseen-finished-task-outweighs-working-task-until-viewed: the
 *   project row shows the finish while the other task's tab shows work. */
import { assertEquals } from "@std/assert";
import { fixture } from "../../support/config.ts";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { test } from "../../support/resources.ts";
import { attentionView } from "../kit/attention-view.ts";
import { clientPage, manualPresence } from "../kit/client-page.ts";
import { coreWorkspace } from "../kit/core-workspace.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { until } from "../kit/waits.ts";

const project = { sidecarId: "local", directory: "/project" };
const viewed = "tstv1-viewed", other = "tstv1-other";
const works = (run: string) => ({ work: { fresh: true, keys: [run] } });
const finished = (terminal: number, runID: string) => ({
  terminal,
  runID,
  outcome: "succeeded" as const,
  terminalOrigin: "live" as const,
  completion: { pending: [], confirmed: terminal },
});

test("sessions finish while the user is away", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const presence = manualPresence();
  const host = new FakeHost({ now: environment.now });
  const core = await coreWorkspace(host, {
    root: await fixture(),
    directory: project.directory,
    sessions: [{ id: viewed }, { id: other }],
    tasks: { Viewed: [viewed], Other: [other] },
  });
  let page = clientPage({ environment, host, history, presence });
  let view = attentionView(page, project);

  const observe = () => ({
    viewed: view.told(core.taskID("Viewed")),
    other: view.told(core.taskID("Other")),
    reports: page.reports,
    calls: host.calls.map(({ method, status }) => [method, status]),
  });
  const connect = async (socket: number) => {
    await until(() => host.connected === socket, `socket ${socket}`, {
      observe,
      abort: () => host.violation(),
    });
    await core.idle();
  };
  const open = async (sessionID: string) => {
    page.client.navigation.requestOpen({ ...project, sessionID });
    await core.settled(
      () =>
        page.client.session.state.selection?.sessionID === sessionID &&
        page.client.session.state.continuity === "ready",
      `the pane of ${sessionID}`,
      observe,
    );
  };
  const tells = async (
    expected: Record<string, string>,
    ...alerts: string[]
  ) => {
    await core.idle();
    const { viewed, other } = observe();
    assertEquals({ viewed, other }, expected);
    assertEquals(view.alerts(), alerts);
  };
  let told = 0;
  /** The finishes the page reported as seen since the last read. */
  const seen = () => {
    const calls = host.callsTo("sessions.seen");
    return calls.slice(told, told = calls.length).flatMap(({ params }) => {
      const { sessionID, terminal, runID } = params as {
        sessionID: string;
        terminal: number;
        runID?: string;
      };
      return terminal ? [`${sessionID} ${terminal} ${runID}`] : [];
    });
  };

  await story("two finishes while the user is away", {
    host,
    revisions: observe,
    cleanup: [() => core.stop(), () => {
      view.stop();
      page.close();
    }],
  }, [
    step("both sessions work while the user reads one", async () => {
      await page.start();
      await connect(1);
      await open(viewed);
      core.native(viewed, works("viewed-1"));
      core.native(other, works("other-1"));
      await tells({
        viewed: "working | working | no helpers | 0",
        other: "working | working | no helpers | 0",
      });
    }),
    step("the open one finishes while the user is away", async () => {
      presence.leave();
      core.native(viewed, finished(100, "viewed-1"));
      await tells({
        viewed: "finished | finished | no helpers | 1",
        other: "finished | working | no helpers | 1",
      }, `+done ${viewed}`);
      assertEquals(seen(), []);
    }),
    step("so does the other one", async () => {
      core.native(other, finished(110, "other-1"));
      await tells({
        viewed: "finished | finished | no helpers | 2",
        other: "finished | finished | no helpers | 2",
      }, `+done ${other}`);
      assertEquals(seen(), []);
    }),
    step("coming back is seeing the open one", async () => {
      presence.comeBack();
      await tells({
        viewed: "finished | none | no helpers | 1",
        other: "finished | finished | no helpers | 1",
      }, `-done ${viewed}`);
      assertEquals(seen(), [`${viewed} 100 viewed-1`]);
    }),
    step("leaving and coming back again changes nothing", async () => {
      presence.leave();
      presence.comeBack();
      await tells({
        viewed: "finished | none | no helpers | 1",
        other: "finished | finished | no helpers | 1",
      });
      assertEquals(seen(), []);
    }),
    step("the other one works again: its alert is taken back", async () => {
      core.native(other, { ...finished(110, "other-1"), ...works("other-2") });
      await tells({
        viewed: "working | none | no helpers | 0",
        other: "working | working | no helpers | 0",
      }, `-done ${other}`);
    }),
    step("its next finish alerts once more", async () => {
      core.native(other, finished(120, "other-2"));
      await tells({
        viewed: "finished | none | no helpers | 1",
        other: "finished | finished | no helpers | 1",
      }, `+done ${other}`);
    }),
    step("a reload keeps it, without another alert", async () => {
      view.stop();
      page.close();
      page = clientPage({ environment, host, history, presence });
      view = attentionView(page, project);
      await page.start();
      await connect(2);
      await tells({
        viewed: "finished | none | no helpers | 1",
        other: "finished | finished | no helpers | 1",
      });
      // A page's first view of a session reports its finish again.
      assertEquals(seen(), [`${viewed} 100 viewed-1`]);
    }),
    step("opening it is seeing it", async () => {
      await open(other);
      await tells({
        viewed: "none | none | no helpers | 0",
        other: "none | none | no helpers | 0",
      });
      assertEquals(seen(), [`${other} 120 other-2`]);
      assertEquals(page.reports, []);
    }),
  ]);
});
