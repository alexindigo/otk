// SPDX-License-Identifier: LGPL-3.0-only
/** A helper reports to its parent, runs again on its own, is cleared, and
 * finishes once more while that Clear is still on its way back. Core derives
 * what needs the user from the native facts; the project row, the tab, the
 * Subagents pill and the badge always say the same, also after a restart and
 * a reload.
 *
 * Covers, from the browser specs:
 * - attention.helper-resumed-results-clear-each-run: a result the parent
 *   received leaves nothing to see, and a restart does not bring it back.
 * - attention.helper-rerun-keeps-delivery-bound-to-run: the first receipt
 *   does not cover the second run; an unseen finish outranks a running
 *   sibling on every surface; Clear's server update shows before its late
 *   receipt (proves the server update arrives ahead of the receipt, not an
 *   instant click); an old Clear does not cover a later run.
 * - attention.delivered-native-helpers-stay-clear-after-sidecar-restart: a
 *   delivered result is still nothing to see after a restart. */
import { assertEquals } from "@std/assert";
import { taskEntityID } from "@otk/protocol";
import { fixture } from "../../support/config.ts";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { test } from "../../support/resources.ts";
import { attentionView } from "../kit/attention-view.ts";
import { clientPage } from "../kit/client-page.ts";
import { coreWorkspace } from "../kit/core-workspace.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { Gate } from "../kit/gate.ts";
import { step, story } from "../kit/story.ts";
import { until } from "../kit/waits.ts";

const project = { sidecarId: "local", directory: "/project" };
const main = "tstv1-main", helper = "tstv1-helper", sibling = "tstv1-sibling";
const running = (run: string) => ({ work: { fresh: true, keys: [run] } });
const finished = (terminal: number, runID: string) => ({
  terminal,
  runID,
  outcome: "succeeded" as const,
  terminalOrigin: "live" as const,
});
/** The parent holds the helper's first result, and only that one. */
const delivered = {
  delivered: {
    parentID: main,
    receipt: "result-1",
    terminal: 20,
    runID: "run-1",
  },
};

test("a helper reports, runs again, is cleared and finishes once more", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const core = await coreWorkspace(host, {
    root: await fixture(),
    directory: project.directory,
    sessions: [
      { id: main },
      { id: helper, parentID: main },
      { id: sibling, parentID: main },
    ],
    tasks: { Main: [main] },
  });
  const task = core.taskID("Main");
  const clearAnswer = new Gate("core to answer Clear");
  const clearReceipt = new Gate("the Clear's receipt");
  host.on("sessions.acknowledge", {
    // Core clears the helpers before the receipt returns; the receipt is late.
    reply: async (call) => {
      await clearAnswer.wait();
      const reply = await core.answer(call);
      await clearReceipt.wait();
      return reply;
    },
  });
  let page = clientPage({ environment, host, history });
  let view = attentionView(page, project);

  const observe = () => ({
    told: view.told(task),
    crumbs: view.crumbs(),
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
    await core.idle();
  };
  const tells = async (expected: string) => {
    await core.idle();
    assertEquals(view.told(task), expected);
  };
  const loseConnection = async () => {
    host.disconnect();
    await until(
      () => page.client.sidecars.state.list[0].status === "reconnecting",
      "the client to notice the loss",
      { observe },
    );
  };
  let clearing: Promise<unknown> | undefined;

  await story("a helper's runs, a Clear, a restart and a reload", {
    host,
    revisions: observe,
    cleanup: [() => core.stop(), () => {
      view.stop();
      page.close();
    }],
  }, [
    step("nothing runs", async () => {
      await page.start();
      await connect(1);
      await open(main);
      await tells("none | none | no helpers | 0");
    }),
    step("the helper works", async () => {
      core.native(helper, running("run-1"));
      await tells("working | working | 1 running | 0");
      assertEquals(
        view.crumbs(),
        [`${main} none`, `${helper} working`],
        "its parent is idle while the working helper appears beside it",
      );
    }),
    step("its parent received the result: nothing is left to see", async () => {
      core.native(helper, { ...finished(20, "run-1"), ...delivered });
      await tells("none | none | no helpers | 0");
    }),
    step("it runs again while a sibling works", async () => {
      core.native(sibling, running("sibling-run"));
      core.native(helper, {
        ...finished(20, "run-1"),
        ...delivered,
        ...running("run-2"),
      });
      await tells("working | working | 2 running | 0");
    }),
    step("nobody received the second result", async () => {
      core.native(helper, { ...finished(40, "run-2"), ...delivered });
      await tells("finished | finished | 1 finished, 1 running | 1");
    }),
    step("Clear's server update shows before its late receipt", async () => {
      clearing = page.client.resources.inbox(project.sidecarId).acknowledge({
        scope: "helpers",
        task: taskEntityID("task", task),
      });
      await until(() => clearAnswer.started, "the Clear at the host", {
        observe,
        abort: () => host.violation(),
      });
      // todo(clear-waits-for-the-server): the view does not change until core answers.
      clearAnswer.release();
      await core.settled(
        () => clearReceipt.started,
        "core to clear the helpers",
        observe,
      );
      await until(
        () => view.told(task) === "working | working | 1 running | 0",
        "the cleared helper to leave",
        { observe },
      );
    }),
    step("the old Clear does not cover the third run", async () => {
      core.native(helper, { ...finished(60, "run-3"), ...delivered });
      await until(
        () =>
          view.told(task) ===
            "finished | finished | 1 finished, 1 running | 1",
        "the third result",
        { observe },
      );
      clearReceipt.release();
      await clearing;
      await tells("finished | finished | 1 finished, 1 running | 1");
    }),
    step("a restarted server says the same", async () => {
      await loseConnection();
      await core.restart();
      host.replaceInstance();
      environment.advance(1_000);
      await connect(2);
      await tells("finished | finished | 1 finished, 1 running | 1");
    }),
    step("so does a reloaded page", async () => {
      view.stop();
      page.close();
      page = clientPage({ environment, host, history });
      view = attentionView(page, project);
      await page.start();
      await connect(3);
      await tells("finished | finished | 1 finished, 1 running | 1");
    }),
    step("opening the helper is seeing it", async () => {
      await open(helper);
      await tells("working | working | 1 running, 1 opened | 0");
      const seen = host.callsTo("sessions.seen").map(({ params }) => params)
        .filter((params) =>
          (params as { sessionID: string }).sessionID === helper
        );
      assertEquals(seen, [{ sessionID: helper, terminal: 60, runID: "run-3" }]);
    }),
    step("the sibling's result is delivered", async () => {
      core.native(sibling, {
        ...finished(80, "sibling-run"),
        delivered: {
          parentID: main,
          receipt: "sibling-result",
          terminal: 80,
          runID: "sibling-run",
        },
      });
      await tells("none | none | 1 opened | 0");
    }),
    step("seen and delivered results stay so after a restart", async () => {
      await loseConnection();
      await core.restart();
      host.replaceInstance();
      environment.advance(1_000);
      await connect(4);
      await tells("none | none | 1 opened | 0");
      assertEquals(page.reports, []);
    }),
  ]);
});
