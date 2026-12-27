// SPDX-License-Identifier: LGPL-3.0-only
/** The user types an answer to an agent's question, reads another session,
 * reloads the page and loses the connection before sending it. The answer is
 * kept through all of it, is sent once as typed, and a refusal gives it back.
 *
 * Covers, from the browser specs:
 * - attention.question-dock-collapse-and-input-survive-return: the answer
 *   so far survives leaving the session.
 * - attention.question-answer-survives-session-switch: an answer on its way
 *   is still on its way after switching, is sent once, and its receipt
 *   settles it. */
import { assertEquals } from "@std/assert";
import {
  nextQuestionSurface,
  requestDockFacts,
  type Selection,
} from "@otk/client";
import type { QuestionRequest } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { type ClientPage, clientPage } from "../kit/client-page.ts";
import { FakeHost, hostFailure } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const project = { sidecarId: "local", directory: "/project" };
const asking = "tstv1-asking", other = "tstv1-other";
const at = (sessionID: string): Selection => ({
  sidecarId: project.sidecarId,
  sessionID,
});
const question: QuestionRequest = {
  id: "question",
  sessionID: asking,
  questions: [{
    text: "Which store?",
    options: [{ label: "SQLite" }, { label: "Files" }],
    multiple: false,
    custom: true,
  }],
};
const typed = "SQLite, but keep the files too";

Deno.test("a typed answer survives until the server has it", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({
    now: environment.now,
    capabilities: ["prompt", "questions"],
  });
  const server = workspace(host, {
    directory: project.directory,
    sessions: [{ id: asking }, { id: other }],
    tasks: { Ask: [asking], Other: [other] },
    opened: [asking, other],
  });
  const pending = [question];
  host.on("question.list", { reply: () => ({ result: [...pending] }) });
  let page: ClientPage = clientPage({ environment, host, history });

  const attention = () =>
    page.client.sidecars.connection(project.sidecarId).attention;
  /** Remembered between decisions, as the open session's view does. */
  let surface: { sessionID: string; requests: QuestionRequest[] } | undefined;
  /** The question the open session shows, with its answer so far. */
  const shown = () => {
    const target = page.client.session.state.selection;
    if (!target) return [];
    const { resources } = page.client;
    const { sessionID } = target;
    const requests = nextQuestionSurface(
      surface?.sessionID === sessionID ? surface.requests : undefined,
      requestDockFacts(
        resources,
        target,
        attention(),
        attention().questions(
          sessionID,
          (id) => resources.entry(target.sidecarId, id),
          true,
        ),
      ),
    );
    surface = { sessionID, requests };
    return requests.map((request) => ({
      id: request.id,
      answer: attention().questionForm(request).answers()[0],
      sending: attention().questionResponse(request.id)?.state ?? "no",
    }));
  };
  const observe = () => ({
    shown: shown(),
    reports: page.reports,
    calls: host.calls.map(({ method, status }) => [method, status]),
  });
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, { observe, abort: () => host.violation() });
  const connect = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const open = async (id: string) => {
    page.client.navigation.requestOpen(at(id));
    await wait(
      () =>
        page.client.session.state.selection?.sessionID === id &&
        page.client.session.state.continuity === "ready",
      `the pane of ${id}`,
    );
    await drain();
  };
  const answers = () =>
    host.callsTo("question.reply").map(({ params }) => params);
  const kept = { id: question.id, answer: [typed], sending: "no" };
  const reply = { requestID: question.id, answers: [[typed]] };
  let answering: Promise<unknown> | undefined;

  await story("a typed answer, a switch, a reload and a refusal", {
    host,
    revisions: observe,
    cleanup: [() => page.close()],
  }, [
    step("the open session asks", async () => {
      await page.start();
      await connect(1);
      await open(asking);
      assertEquals(shown(), [{ ...kept, answer: [] }]);
    }),
    step("a typed answer survives reading another session", async () => {
      attention().questionForm(question).typeOwn(0, typed);
      await open(other);
      assertEquals(shown(), []);
      await open(asking);
      assertEquals(shown(), [kept]);
    }),
    step("and a reload", async () => {
      page.close();
      surface = undefined;
      page = clientPage({ environment, host, history });
      await page.start();
      await connect(2);
      await wait(() => shown().length, "the question");
      assertEquals(shown(), [kept]);
    }),
    step("and stays on screen without a connection", async () => {
      host.disconnect();
      await wait(
        () => page.client.sidecars.state.list[0].status === "reconnecting",
        "the client to notice the loss",
      );
      assertEquals(shown(), [kept]);
      environment.advance(1_000);
      await connect(3);
      await open(asking);
      assertEquals(shown(), [kept]);
      assertEquals(answers(), [], "nothing was sent for the user");
    }),
    step("a refused answer is given back, not sent again", async () => {
      host.on("question.reply", {
        times: 1,
        reply: { error: hostFailure("busy") },
      });
      await page.client.actions.question(reply).catch(() => {});
      await drain();
      assertEquals(answers(), [reply]);
      assertEquals(shown(), [{ ...kept, sending: "failed" }]);
    }),
    step("sent again, it is on its way through a switch", async () => {
      const receipt = host.hold("question.reply");
      answering = page.client.actions.question(reply);
      await wait(() => receipt.started, "the answer at the server");
      await open(other);
      await open(asking);
      assertEquals(shown(), [{ ...kept, sending: "sending" }]);
      assertEquals(answers(), [reply, reply]);
      pending.length = 0;
      receipt.release();
      await answering;
    }),
    step("its receipt settles it", async () => {
      await drain();
      assertEquals(shown(), []);
      await open(other);
      await open(asking);
      assertEquals(shown(), []);
      assertEquals(answers(), [reply, reply]);
    }),
  ]);
});
