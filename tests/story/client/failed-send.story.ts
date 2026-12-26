// SPDX-License-Identifier: LGPL-3.0-only
/** The user sends, the send fails, and what they typed is still there to send
 * again: first a failure before anything leaves the page, then a refusal by
 * the server. */
import { assert, assertEquals } from "@std/assert";
import {
  type ComposerSubmitFeature,
  createComposerAction,
  effectiveSelection,
  hasDraftContent,
  type Selection,
  serialize,
  sessionKey,
  submitComposerDraft,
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
import { type ClientPage, clientPage } from "../kit/client-page.ts";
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

/** The composer's owners bound to the page the way the session view binds
 * them, without a view. */
function composer(page: ClientPage, features: ComposerSubmitFeature[]) {
  const { actions, drafts, sidecars } = page.client;
  const failures: unknown[] = [];
  const draft = () => drafts.current(key);
  const action = createComposerAction({
    draft,
    facts: (value) => ({
      active: true,
      suspended: false,
      connected: sidecars.state.list[0].status === "connected",
      supported: true,
      stopSupported: true,
      content: hasDraftContent(value),
      chips: value.chips,
      unstarted: 0,
      running: false,
    }),
    prepare: () => Promise.resolve(),
    send: (value, activation, delivery) =>
      submitComposerDraft(
        {
          features,
          capture: (sent) => drafts.captureSend(key, sent),
          serialize,
          selection: (value) => effectiveSelection(value, { agents: [] }),
          send: async (parts, _mode, selection, capture, mode) => {
            await actions.prompt(parts, selection, capture, mode, target);
          },
          fail: (cause) => void failures.push(cause),
        },
        value,
        activation,
        delivery,
      ),
    stop: () => Promise.resolve(),
    refuse: (reason) => void failures.push(reason),
    begin: () => {},
  });
  return {
    failures,
    text: () => draft().input,
    type: (input: string) =>
      drafts.writer(key)((value) => ({ ...value, input })),
    /** Press Send, reporting a failure as the view does. */
    send: () =>
      action.activate("button").catch((cause) => void failures.push(cause)),
    sendable: () => action.state.available,
  };
}

Deno.test("a failed send keeps the typed text to send again", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({ now: environment.now });
  scriptServer(host);
  const page = clientPage({ environment, host, history: manualHistory() });
  const broken = new Error("Commands could not be read");
  const told: string[] = [];
  let failing = true;
  const input = composer(page, [{
    submit() {
      if (failing) throw broken;
      return false;
    },
    submitted: (draft) => void told.push(draft.input),
  }]);
  let messageID = "";
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        pane: page.client.navigation.pane(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const held = () =>
    (page.client.drafts.prompts?.snapshot() ?? []).map((record) => ({
      id: record.messageID,
      phase: record.phase,
      text: "content" in record ? record.content.input : undefined,
    }));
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
      input.type(typed);
      messageID = page.client.drafts.prompts!.draft(key)!.messageID;
      assert(input.sendable());
    }),
    step("the send fails before it leaves the page", async () => {
      await input.send();
      assertEquals(input.failures, [broken]);
      assertEquals(sends(), []);
      assertEquals(told, []);
      assertEquals(input.text(), typed);
      assertEquals(held(), [{ id: messageID, phase: "draft", text: typed }]);
      assert(input.sendable(), "the same draft can be sent again");
    }),
    step("send again and the server refuses it", async () => {
      failing = false;
      await input.send();
      assertEquals(sends(), [{ messageID, parts, status: "rejected" }]);
      assertEquals(told, [typed]);
      assertEquals(held(), [{ id: messageID, phase: "not-sent", text: typed }]);
      assertEquals(input.failures, [broken], "the message shows this failure");
    }),
    step("take the refused message back into the composer", () => {
      page.client.actions.ledger(target).run(messageID, "recoverDraft");
      assertEquals(input.text(), typed);
      assertEquals(held(), [{ id: messageID, phase: "draft", text: typed }]);
      assert(input.sendable());
    }),
    step("send it a last time and the server accepts it", async () => {
      await input.send();
      assertEquals(sends().slice(1), [{ messageID, parts, status: "replied" }]);
      assertEquals(input.text(), "");
      assertEquals(held(), []);
      assertEquals(told, [typed, typed]);
      assertEquals(input.failures, [broken]);
    }),
  ]);
});
