// SPDX-License-Identifier: LGPL-3.0-only
/** The open session asks for a permission. Another client answers it, and the
 * next one loses its connection before the user replies. The composer's dock
 * never shows a request that can no longer be answered, and keeps its place
 * only while the server still reports the request. */
import { assertEquals } from "@std/assert";
import {
  nextPermissionDock,
  type PermissionDockState,
  requestDockFacts,
  type Selection,
} from "@otk/client";
import {
  type ContentOp,
  type EntityState,
  type IndexEntry,
  type PermissionRequest,
  projectSessionHierarchy,
  type TranscriptVersion,
} from "@otk/protocol";
import { standardPermissionOptions } from "../../fixtures/permission-options.ts";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { clientPage } from "../kit/client-page.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { DEFAULT_TURNS, until } from "../kit/waits.ts";

const directory = "/project";
const target: Selection = { sidecarId: "local", sessionID: "tstv1-ask" };
const { sessionID } = target;
const version: TranscriptVersion = { generation: 0, revision: 0 };
const task = {
  id: "task",
  name: "Task",
  order: 0,
  directory,
  sessions: [sessionID],
};
const row: IndexEntry = {
  id: sessionID,
  directory,
  projectID: "project",
  title: "Ask",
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
const hierarchy = projectSessionHierarchy([row], [task]).get(sessionID);
const ask = (id: string, time: number): PermissionRequest => ({
  id,
  sessionID,
  time,
  kind: "bash",
  title: "bash",
  patterns: [],
  alwaysPatterns: [],
  options: standardPermissionOptions,
  detail: { kind: "generic", summary: id },
});
const first = ask("first", 1), second = ask("second", 2);

/** The last view the client announced: it refuses baselines of older ones. */
const viewEpoch = (host: FakeHost): number | undefined =>
  host.frames.flatMap(({ frame }) => frame.t === "view" ? [frame.epoch] : [])
    .at(-1);

/** What the server knows: the native requests, and the evidence it published,
 * which trails them. */
function scriptServer(host: FakeHost) {
  const pending: PermissionRequest[] = [];
  let evidence: string[] = [], revision = 0, seq = 0;
  const clock = () => ({ epoch: "story", seq });
  const entity = (): EntityState => ({
    kind: "session",
    id: sessionID,
    state: evidence.length ? "blocked" : "none",
    previous: "none",
    counts: { blocked: evidence.length, working: 0, finished: 0, unseen: 0 },
    evidence: {
      work: false,
      permissions: evidence.length,
      questions: 0,
      descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      requests: { permissions: evidence.map((id) => ({ id })), questions: [] },
    },
  });
  const publish = (event: ContentOp) => {
    seq++;
    host.publish(sessionID, { t: "content", sessionID, clock: clock(), event });
  };
  host.allowSubscriptions(sessionID)
    .on("session.messages", {
      reply: () => ({
        result: fixturePage(sessionID, [], undefined, undefined, clock()),
      }),
    })
    .on("permission.list", { reply: () => ({ result: [...pending] }) })
    .on("tasks.destination", {
      reply: { result: { directory, hierarchy, task } },
    })
    .on("tasks.list", { reply: { result: [task] } })
    // Bookkeeping the journey does not assert.
    .on("layout.location", { reply: { result: {} } })
    .on("projects.visit", { reply: { result: null } })
    .on("sessions.opened", { reply: { result: true } })
    .on("sessions.seen", { reply: { result: 0 } });
  return {
    ask(request: PermissionRequest) {
      pending.push(request);
      publish({ op: "permission.upsert", request });
    },
    /** Another client's answer, whether or not this page is connected. */
    answer(request: PermissionRequest) {
      pending.splice(pending.indexOf(request), 1);
      if (host.connected) {
        publish({ op: "permission.remove", requestID: request.id, sessionID });
      } else seq++;
    },
    /** The evidence catches up with the native requests. */
    catchUp() {
      evidence = pending.map(({ id }) => id);
      if (!host.connected) return;
      host.push({
        t: "inbox.patch",
        generation: "story",
        from: revision,
        revision: ++revision,
        ops: [{ op: "entity.upsert", value: entity() }],
      });
    },
    /** What it publishes after every welcome. */
    baseline() {
      host.push({
        t: "index.snapshot",
        rev: 1,
        entries: [{ ...row, hierarchy }],
      });
      host.push({
        t: "inbox.snapshot",
        epoch: viewEpoch(host),
        generation: "story",
        revision,
        inbox: {
          projects: [],
          tasks: [task],
          pathTemplates: [],
          seen: {},
          finishes: {},
          entities: { [`session:${sessionID}`]: entity() },
        },
      });
    },
    position: () => ({ clock: clock(), version }),
  };
}

const describe = ({ request, held }: PermissionDockState) =>
  request ? `asks ${request.id}` : held ? `holds ${held.id}` : "empty";

Deno.test("a permission is answered elsewhere, and another loses its connection", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const host = new FakeHost({
    now: environment.now,
    capabilities: ["prompt", "permissions"],
  });
  const server = scriptServer(host);
  const page = clientPage({ environment, host, history: manualHistory() });
  const { navigation, resources, session, sidecars } = page.client;
  const { attention } = sidecars.connection(target.sidecarId);

  let dock: PermissionDockState | undefined;
  /** Every change of what the dock shows since the last check, in order. */
  const changes: string[] = [];
  /** Decide again, as the view's memo does when a fact changes. */
  const look = () => {
    const next = nextPermissionDock(
      dock,
      requestDockFacts(
        resources,
        target,
        attention,
        attention.permissions(
          sessionID,
          (id) => resources.entry(target.sidecarId, id),
          true,
        ),
      ),
    );
    // Reading a request again gives it a new body: a new dock, shown the same.
    if (!dock || describe(next) !== describe(dock)) {
      changes.push(describe(next));
    }
    dock = next;
  };
  const dockShows = async (...expected: string[]) => {
    for (let turn = 0; turn < DEFAULT_TURNS; turn++) {
      look();
      await Promise.resolve();
    }
    assertEquals(changes.splice(0), expected);
  };
  const wait = <T>(read: () => T, awaited: string) =>
    until(
      () => {
        look();
        return read();
      },
      awaited,
      {
        observe: () => ({
          dock,
          continuity: session.state.continuity,
          calls: host.calls.map(({ method, status }) => [method, status]),
        }),
        abort: () => host.violation(),
      },
    );
  const ready = () =>
    wait(
      () => session.state.continuity === "ready" && !session.state.loading,
      "the transcript",
    );
  const loseConnection = async () => {
    host.disconnect();
    await wait(
      () => sidecars.state.list[0].status === "reconnecting",
      "the client to notice the loss",
    );
  };

  await story("a permission dock through answers and a lost connection", {
    host,
    revisions: () => session.state.clock,
    cleanup: [() => page.close()],
  }, [
    step("open the session", async () => {
      await page.start();
      await wait(() => host.connected === 1, "the page's connection");
      server.baseline();
      navigation.requestOpen(target);
      await ready();
      await dockShows("empty");
    }),
    step("a permission arrives", async () => {
      server.ask(first);
      await dockShows();
      server.catchUp();
      await dockShows("asks first");
    }),
    step("another client answers it: held, then cleared", async () => {
      server.answer(first);
      await dockShows("holds first");
      server.catchUp();
      await dockShows("empty");
    }),
    step("the next one loses its connection", async () => {
      server.ask(second);
      server.catchUp();
      await dockShows("asks second");
      await loseConnection();
      await dockShows("empty");
    }),
    step("it returns with the connection", async () => {
      const from = server.position();
      environment.advance(1_000);
      await wait(() => host.connected === 2, "the second connection");
      server.baseline();
      host.publish(sessionID, {
        t: "transcript.resume",
        sessionID,
        delta: { from, clock: from.clock, events: [] },
      });
      await ready();
      await dockShows("asks second");
    }),
    step("a typed reply keeps it on screen while disconnected", async () => {
      attention.draft("permission", second.id, "not that directory");
      await loseConnection();
      await dockShows();
    }),
    step("answered elsewhere meanwhile, it is gone on return", async () => {
      server.answer(second);
      server.catchUp();
      environment.advance(1_000);
      await wait(() => host.connected === 3, "the third connection");
      // The requests are read again before the evidence arrives.
      await dockShows("holds second");
      server.baseline();
      // No delta: the page reads the session again.
      host.publish(sessionID, { t: "transcript.resume", sessionID });
      await ready();
      await dockShows("empty");
      assertEquals(page.reports, []);
    }),
  ]);
});
