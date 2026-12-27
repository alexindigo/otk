// SPDX-License-Identifier: LGPL-3.0-only
/** The user sends in one session, moves on to another before OTK answers,
 * loses the connection, and reloads the page. */
import { assert, assertEquals } from "@std/assert";
import type { Selection } from "@otk/client";
import {
  type ContentClock,
  type ContentOp,
  type IndexEntry,
  type OutboxPrompt,
  projectSessionHierarchy,
  type TranscriptVersion,
  type UserMessage,
} from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { type ClientPage, clientPage } from "../kit/client-page.ts";
import { FakeHost, type HostCall } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { until } from "../kit/waits.ts";

const directory = "/project";
const first: Selection = { sidecarId: "local", sessionID: "tstv1-first" };
const second: Selection = { sidecarId: "local", sessionID: "tstv1-second" };
const sent = "sent from the first session";
const typed = "still typing in the second session";
const version: TranscriptVersion = { generation: 0, revision: 0 };

const task = {
  id: "task",
  name: "Task",
  order: 0,
  directory,
  sessions: [first.sessionID, second.sessionID],
};

function sessionRow(id: string): IndexEntry {
  return {
    id,
    directory,
    projectID: "project",
    title: id,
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
}
const rows = task.sessions.map(sessionRow);
const hierarchy = projectSessionHierarchy(rows, [task]);

const sessionOf = (call: HostCall) =>
  (call.params as { sessionID: string }).sessionID;
const keyOf = (target: Selection) => `${target.sidecarId}/${target.sessionID}`;

/** A session's transcript as the server holds it. */
function serverTranscript(sessionID: string) {
  const messages: UserMessage[] = [];
  const clock = (): ContentClock => ({ epoch: "story", seq: messages.length });
  return {
    messages,
    clock,
    append(id: string): { clock: ContentClock; event: ContentOp } {
      const message: UserMessage = {
        id,
        sessionID,
        role: "user",
        time: { created: messages.length + 1 },
        parts: [],
      };
      messages.push(message);
      return { clock: clock(), event: { op: "message.upsert", message } };
    },
  };
}

/** Script what the server answers besides the reply the story holds. */
function scriptServer(
  host: FakeHost,
  transcripts: Record<string, ReturnType<typeof serverTranscript>>,
) {
  host.allowSubscriptions(...task.sessions)
    .on("session.messages", {
      reply: (call) => {
        const { messages, clock } = transcripts[sessionOf(call)];
        return {
          result: fixturePage(
            sessionOf(call),
            messages,
            undefined,
            undefined,
            clock(),
          ),
        };
      },
    })
    .on("tasks.destination", {
      reply: (call) => ({
        result: { directory, hierarchy: hierarchy.get(sessionOf(call)), task },
      }),
    })
    .on("tasks.list", { reply: { result: [task] } })
    .on("storage.reconcile", {
      reply: (call) => ({
        result: (call.params as { probes: unknown[] }).probes.map(() => ({
          state: "current",
        })),
      }),
    })
    // Bookkeeping the journey does not assert.
    .on("layout.location", { reply: { result: {} } })
    .on("projects.visit", { reply: { result: null } })
    .on("sessions.opened", { reply: { result: true } })
    .on("sessions.seen", { reply: { result: 0 } });
}

/** The index and inbox a server publishes after every welcome. */
function publishBaseline(host: FakeHost): void {
  host.push({
    t: "index.snapshot",
    rev: 1,
    entries: rows.map((row) => ({ ...row, hierarchy: hierarchy.get(row.id) })),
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

Deno.test("send, switch session, reconnect and reload", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const transcript = serverTranscript(second.sessionID);
  const background = serverTranscript(first.sessionID);
  scriptServer(host, {
    [first.sessionID]: background,
    [second.sessionID]: transcript,
  });
  const reply = host.hold("session.outbox.enqueue", {
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });

  let page: ClientPage = clientPage({ environment, host, history });
  let sentID = "", draftID = "";
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        pane: page.client.navigation.pane(),
        status: page.client.sidecars.state.list.map(({ status }) => status),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const connected = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    publishBaseline(host);
  };
  const open = async (target: Selection) => {
    assert(page.client.navigation.requestOpen(target));
    await shows(target);
  };
  const shows = (target: Selection) =>
    wait(() => {
      const { session, navigation } = page.client;
      return navigation.pane().session?.sessionID === target.sessionID &&
        session.state.selection?.sessionID === target.sessionID &&
        session.state.continuity === "ready" && !session.state.loading;
    }, `the pane of ${target.sessionID}`);
  /** The one destination: route, pane and selection agree. */
  const assertDestination = (target: Selection) => {
    const { session, navigation } = page.client;
    assertEquals(
      {
        route: history.location.hash,
        pane: navigation.pane().session?.sessionID,
        selection: session.state.selection?.sessionID,
      },
      {
        route: `#/${keyOf(target)}`,
        pane: target.sessionID,
        selection: target.sessionID,
      },
    );
  };
  /** Everything the user wrote that this browser still holds. */
  const held = () =>
    (page.client.drafts.prompts?.snapshot() ?? []).map((record) => ({
      id: record.messageID,
      session: record.session,
      phase: record.phase,
      text: "content" in record ? record.content.input : undefined,
    }));
  const write = (target: Selection, input: string): string => {
    page.client.drafts.writer(keyOf(target))((draft) => ({ ...draft, input }));
    return page.client.drafts.prompts!.draft(keyOf(target))!.messageID;
  };
  const shownMessages = () =>
    page.client.session.state.content.messages.map(({ id }) => id);
  const reads = () => host.callsTo("session.messages").map(sessionOf);
  const typedDraft = () => ({
    id: draftID,
    session: keyOf(second),
    phase: "draft" as const,
    text: typed,
  });
  /** The prompt went out once, under its draft's identity. */
  const assertSentOnce = () => {
    const [call, ...repeats] = host.callsTo("session.outbox.enqueue");
    assertEquals(repeats, []);
    const params = call.params as OutboxPrompt;
    assertEquals(
      [params.sessionID, params.messageID, params.parts],
      [first.sessionID, sentID, [{ kind: "text", text: sent }]],
    );
    assertEquals(call.ref?.clientID, host.calls[0].ref?.clientID);
  };

  await story("send, switch session, reconnect and reload", {
    host,
    revisions: () => page.client.session.state.clock,
    cleanup: [() => page.close()],
  }, [
    step("select the first session", async () => {
      await page.start();
      await connected(1);
      await open(first);
      assertDestination(first);
      assertEquals(reads(), [first.sessionID]);
    }),
    step("send with the reply held", async () => {
      sentID = write(first, sent);
      const { actions, drafts } = page.client;
      const capture = drafts.captureSend(
        keyOf(first),
        drafts.current(keyOf(first)),
      );
      void actions.prompt([{ kind: "text", text: sent }], {}, capture);
      await wait(() => reply.started, "the prompt at the host");
      assertSentOnce();
      assertEquals(held(), [
        { id: sentID, session: keyOf(first), phase: "sending", text: sent },
      ]);
      assertEquals(shownMessages(), [sentID]);
    }),
    step("switch to the second session and type there", async () => {
      await open(second);
      draftID = write(second, typed);
      assertDestination(second);
      assertEquals(shownMessages(), []);
      assertEquals(held(), [
        { id: sentID, session: keyOf(first), phase: "sending", text: sent },
        typedDraft(),
      ]);
      assertEquals(
        // A session the user opened stays live for the page's lifetime.
        host.openSubscriptions().map(({ sessionID }) => sessionID),
        [first.sessionID, second.sessionID],
      );
    }),
    step("release the old reply", async () => {
      reply.release();
      await wait(() => held().length === 1, "OTK's receipt for the prompt");
      assertDestination(second);
      assertEquals(shownMessages(), []);
      assertEquals(held(), [typedDraft()]);
      assert(page.client.actions.ledger(first).owns(sentID));
    }),
    step("a late message stays in the first session's transcript", async () => {
      let updates = 0;
      const { session } = page.client;
      const release = session.subscribe(() => updates++);
      host.publish(first.sessionID, {
        t: "content",
        sessionID: first.sessionID,
        ...background.append("msg_late"),
      });
      await wait(
        () =>
          session.transcripts.get(first)!.state.messageIDs.includes("msg_late"),
        "the late message",
      );
      release();
      assertEquals(updates, 0, "the selected session is untouched");
      assertEquals(shownMessages(), []);
    }),
    step("receive a live message, then lose the socket", async () => {
      host.publish(second.sessionID, {
        t: "content",
        sessionID: second.sessionID,
        ...transcript.append("msg_live"),
      });
      await wait(() => shownMessages().length === 1, "the live message");
      host.disconnect();
      await wait(
        () => page.client.sidecars.state.list[0].status === "reconnecting",
        "the client to notice the loss",
      );
      assertDestination(second);
      assertEquals(shownMessages(), ["msg_live"]);
      assertEquals(held(), [typedDraft()]);
    }),
    step("reconnect and resume from the last accepted message", async () => {
      const from = { clock: transcript.clock(), version };
      const other = { clock: background.clock(), version };
      const missed = transcript.append("msg_missed");
      environment.advance(1_000);
      await connected(2);
      assertEquals(
        host.openSubscriptions().map(({ sessionID, from }) => ({
          sessionID,
          from,
        })),
        [
          { sessionID: first.sessionID, from: other },
          { sessionID: second.sessionID, from },
        ],
      );
      host.publish(second.sessionID, {
        t: "transcript.resume",
        sessionID: second.sessionID,
        delta: { from, clock: missed.clock, events: [missed] },
      });
      await wait(() => shownMessages().length === 2, "the missed message");
      assertEquals(shownMessages(), ["msg_live", "msg_missed"]);
      assertDestination(second);
      assertEquals(held(), [typedDraft()]);
      // Resuming replaces reading the transcript again.
      assertEquals(reads(), [first.sessionID, second.sessionID]);
      assertSentOnce();
    }),
    step("reload the page on the retained storage", async () => {
      const retired = page;
      const updates: string[] = [];
      retired.close();
      assertEquals(
        host.connected,
        undefined,
        "the closed page left its socket",
      );
      assertEquals(host.openSubscriptions(), []);
      const { session, navigation, drafts, sidecars } = retired.client;
      session.subscribe(() => updates.push("session"));
      navigation.subscribe(() => updates.push("navigation"));
      drafts.subscribe(() => updates.push("drafts"));
      sidecars.subscribe(() => updates.push("servers"));

      page = clientPage({ environment, host, history });
      await page.start();
      await connected(3);
      await shows(second);
      assertDestination(second);
      assertEquals(held(), [typedDraft()]);
      assertEquals(shownMessages(), ["msg_live", "msg_missed"]);
      assertEquals(reads(), [
        first.sessionID,
        second.sessionID,
        second.sessionID,
      ]);
      assertSentOnce();

      host.publish(second.sessionID, {
        t: "content",
        sessionID: second.sessionID,
        ...transcript.append("msg_after"),
      });
      await wait(() => shownMessages().length === 3, "the page's own update");
      assertEquals(updates, [], "the closed page hears nothing");
      assertEquals(page.reports, []);
    }),
  ]);
});
