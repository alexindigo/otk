// SPDX-License-Identifier: LGPL-3.0-only
/** The user reads one task while a helper of another task needs an answer.
 * A permission that is answered at once disturbs nobody; one that stays shows
 * on every surface at the same moment and alerts once, until it is answered.
 * A question does not wait, and is still shown after a lost connection and a
 * reload.
 *
 * Covers, from the browser specs:
 * - attention.permission-grace-*-settled and -persistent, for a background
 *   helper: nothing shows during the grace, then every lamp turns together.
 * - attention.project-task-lamps-keep-all-mandatory-activity-visible-through-
 *   collapse-reload: only that a blocked session's project and tab lamps are
 *   back after a reload. */
import { assertEquals } from "@std/assert";
import { fixture } from "../../support/config.ts";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { test } from "../../support/resources.ts";
import { attentionView } from "../kit/attention-view.ts";
import { clientPage } from "../kit/client-page.ts";
import { coreWorkspace } from "../kit/core-workspace.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { until } from "../kit/waits.ts";

const project = { sidecarId: "local", directory: "/project" };
const reading = "tstv1-reading", main = "tstv1-main", helper = "tstv1-helper";
const work = { work: { fresh: true, keys: ["run-1"] } };
const asks = (...keys: string[]) => ({
  ...work,
  permissions: { fresh: true, keys },
});
const questions = (...keys: string[]) => ({
  ...work,
  inputs: { fresh: true, keys },
});

test("a background helper asks for permission, then asks a question", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const core = await coreWorkspace(host, {
    root: await fixture(),
    directory: project.directory,
    sessions: [{ id: reading }, { id: main }, { id: helper, parentID: main }],
    tasks: { Reading: [reading], Work: [main] },
  });
  const task = core.taskID("Work");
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
  const shows = (expected: string) => {
    assertEquals(view.told(task), expected);
    // The open task needs nothing, whatever the other one does.
    assertEquals(view.crumbs(), [`${reading} none`]);
  };
  const tells = async (expected: string, ...alerts: string[]) => {
    await core.idle();
    shows(expected);
    assertEquals(view.alerts(), alerts);
  };
  const quiet = "working | working | 1 running | 0";
  const needsYou = "blocked | blocked | 1 needs you | 1";

  await story("a background helper needs the user", {
    host,
    revisions: observe,
    cleanup: [() => core.stop(), () => {
      view.stop();
      page.close();
    }],
  }, [
    step("read one task while a helper of another works", async () => {
      core.native(helper, work);
      await page.start();
      await connect(1);
      page.client.navigation.requestOpen({ ...project, sessionID: reading });
      await core.settled(
        () =>
          page.client.session.state.selection?.sessionID === reading &&
          page.client.session.state.continuity === "ready",
        "the open session",
        observe,
      );
      await tells(quiet);
    }),
    step("a permission answered at once disturbs nobody", async () => {
      core.native(helper, asks("answered-at-once"));
      core.clock.advanceTo(core.clock.now() + 1_000);
      await tells(quiet);
      core.native(helper, work);
      core.clock.advanceTo(core.clock.now() + 60_000);
      await tells(quiet);
    }),
    step("one that stays shows everywhere, and alerts once", async () => {
      core.native(helper, asks("stays"));
      core.clock.advanceTo(core.clock.now() + 1_000);
      await tells(quiet);
      core.clock.runNext();
      await tells(needsYou, `+permission ${helper}`);
    }),
    step("its answer takes everything back", async () => {
      core.native(helper, work);
      await tells(quiet, `-permission ${helper}`);
    }),
    step("a question does not wait", async () => {
      core.native(helper, questions("question"));
      await tells(needsYou, `+question ${helper}`);
    }),
    step("a lost connection shows it again", async () => {
      host.disconnect();
      await until(
        () => page.client.sidecars.state.list[0].status === "reconnecting",
        "the client to notice the loss",
        { observe },
      );
      environment.advance(1_000);
      await connect(2);
      shows(needsYou);
    }),
    step("so does a reload", async () => {
      view.stop();
      page.close();
      page = clientPage({ environment, host, history });
      view = attentionView(page, project);
      await page.start();
      await connect(3);
      shows(needsYou);
    }),
    step("until it is answered", async () => {
      core.native(helper, work);
      await core.idle();
      shows(quiet);
      assertEquals(page.reports, []);
    }),
  ]);
});
