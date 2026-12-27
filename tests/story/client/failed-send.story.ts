// SPDX-License-Identifier: LGPL-3.0-only
/** The user sends, the send fails, and what they typed is still there to send
 * again: first a failure before anything leaves the page, then a refusal by
 * the server. */
import { assert, assertEquals } from "@std/assert";
import {
  type ComposerSubmitFeature,
  type Selection,
  sessionKey,
} from "@otk/client";
import {
  type IndexEntry,
  type OutboxPrompt,
  projectSessionHierarchy,
  type PromptPart,
} from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { clientPage } from "../kit/client-page.ts";
import { boundComposer } from "../kit/composer.ts";
import { FakeHost, hostFailure } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { until } from "../kit/waits.ts";

const directory = "/project";
const target: Selection = { sidecarId: "local", sessionID: "tstv1-send" };
const key = sessionKey(target.sidecarId, target.sessionID);
const typed = "words the user must not lose";
const task = {
  id: "task",
  name: "Task",
  order: 0,
  directory,
  sessions: [target.sessionID],
};
const row: IndexEntry = {
  id: target.sessionID,
  directory,
  projectID: "project",
  title: "Session",
  timeCreated: 1,
  timeUpdated: 1,
  archived: false,
  status: "idle",
  activityAuthority: "current",
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
  digest: { state: "ready", revision: 1, turns: {} },
};
const hierarchy = projectSessionHierarchy([row], [task]).get(row.id);

function scriptServer(host: FakeHost): void {
  host.allowSubscriptions(target.sessionID)
    .on("session.messages", {
      reply: {
        result: fixturePage(target.sessionID, [], undefined, undefined, {
          epoch: "story",
          seq: 0,
        }),
      },
    })
    .on("tasks.destination", {
      reply: { result: { directory, hierarchy, task } },
    })
    .on("tasks.list", { reply: { result: [task] } })
    // Bookkeeping the journey does not assert.
    .on("layout.location", { reply: { result: {} } })
    .on("projects.visit", { reply: { result: null } })
    .on("sessions.opened", { reply: { result: true } })
    .on("sessions.seen", { reply: { result: 0 } })
    .on("session.outbox.enqueue", {
      times: 1,
      reply: { rejected: hostFailure("prompt-refused") },
    })
    .on("session.outbox.enqueue", {
      reply: (call) => ({
        result: {
          messageID: (call.params as OutboxPrompt).messageID,
          state: { phase: "admitted" },
        },
      }),
    });
}

function publishBaseline(host: FakeHost): void {
  host.push({
    t: "index.snapshot",
    rev: 1,
    entries: [{ ...row, hierarchy }],
  });
  host.push({
    t: "inbox.snapshot",
    generation: "story",
    revision: 0,
    inbox: {
      projects: [],
      tasks: [task],
      pathTemplates: [],
      seen: {},
      finishes: {},
      entities: {},
    },
  });
}

Deno.test("a failed send keeps the typed text to send again", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  scriptServer(host);
  const page = clientPage({ environment, host, history: manualHistory() });
  const broken = new Error("Commands could not be read");
  const told: string[] = [];
  let failing = true;
  const features: ComposerSubmitFeature[] = [{
    submit() {
      if (failing) throw broken;
      return false;
    },
    submitted: (draft) => void told.push(draft.input),
  }];
  const input = boundComposer(() => page, target, { features });
  let messageID = "";
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        pane: page.client.navigation.pane(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const sends = () =>
    host.callsTo("session.outbox.enqueue").map((call) => {
      const { messageID, parts } = call.params as OutboxPrompt;
      return { messageID, parts, status: call.status };
    });
  const parts: PromptPart[] = [{ kind: "text", text: typed }];

  await story("a failed send keeps the typed text to send again", {
    host,
    revisions: () => page.client.session.state.clock,
    cleanup: [() => page.close()],
  }, [
    step("open the session and type", async () => {
      await page.start();
      await wait(() => host.connected === 1, "the welcomed socket");
      publishBaseline(host);
      assert(page.client.navigation.requestOpen(target));
      await wait(() => {
        const { state } = page.client.session;
        return state.selection?.sessionID === target.sessionID &&
          state.continuity === "ready" && !state.loading;
      }, "the session's pane");
      messageID = input.write(typed);
      assertEquals(
        page.client.drafts.prompts!.draft(key)!.messageID,
        messageID,
      );
      assert(input.sendable());
    }),
    step("the send fails before it leaves the page", async () => {
      await input.send();
      assertEquals(input.failures, [broken]);
      assertEquals(sends(), []);
      assertEquals(told, []);
      assertEquals(input.text(), typed);
      assertEquals(input.held(), [{
        id: messageID,
        phase: "draft",
        text: typed,
      }]);
      assert(input.sendable(), "the same draft can be sent again");
    }),
    step("send again and the server refuses it", async () => {
      failing = false;
      await input.send();
      assertEquals(sends(), [{ messageID, parts, status: "rejected" }]);
      assertEquals(told, [typed]);
      assertEquals(input.held(), [{
        id: messageID,
        phase: "not-sent",
        text: typed,
      }]);
      assertEquals(input.failures, [broken], "the message shows this failure");
    }),
    step("take the refused message back into the composer", () => {
      page.client.actions.ledger(target).run(messageID, "recoverDraft");
      assertEquals(input.text(), typed);
      assertEquals(input.held(), [{
        id: messageID,
        phase: "draft",
        text: typed,
      }]);
      assert(input.sendable());
    }),
    step("send it a last time and the server accepts it", async () => {
      await input.send();
      assertEquals(sends().slice(1), [{ messageID, parts, status: "replied" }]);
      assertEquals(input.text(), "");
      assertEquals(input.held(), []);
      assertEquals(told, [typed, typed]);
      assertEquals(input.failures, [broken]);
    }),
  ]);
});
