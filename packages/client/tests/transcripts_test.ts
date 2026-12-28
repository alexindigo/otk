// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import type {
  ClientFrame,
  ContentOp,
  FormRequest,
  Message,
  MessagePolicy,
  PermissionRequest,
  QuestionRequest,
} from "@otk/protocol";
import {
  createTranscripts,
  openedReleased,
  type TranscriptClock,
} from "../transcripts.ts";
import { resolveSessionSelectionContext } from "../prompt-selection.ts";
import { SidecarConnection } from "../connection.ts";
import { RequestReleased } from "../failures.ts";
import { createDrafts } from "../drafts.ts";
import { sessionKey } from "../index.ts";
import {
  notificationFailure,
  operationFailureNote,
  type OperationReport,
  type OperationReportPort,
  sessionFailurePlacement,
} from "../failure-features.ts";
import {
  connectRequests,
  fixtureFailure,
  type FixtureRequest,
  fixtureRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import { createState, type StateFactory } from "../state.ts";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";
import {
  entityKey,
  type EntityState,
  type LoadCoverage,
  MESSAGE_PAGE_SIZE,
} from "@otk/protocol";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

function clock() {
  let now = 0, serial = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const value: TranscriptClock = {
    now: () => now,
    set: (run, ms) => {
      const id = ++serial;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clear: (id) => {
      timers.delete(id as number);
    },
  };
  return {
    value,
    get timers() {
      return timers.size;
    },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...timers].find(([, timer]) => timer.at <= now);
        if (!due) return;
        timers.delete(due[0]);
        due[1].run();
      }
    },
  };
}
const target = (sessionID: string) => ({ sidecarId: "server", sessionID });
const scope = (directory = "/a") => ({ sidecarId: "server", directory });
const turns = async () => {
  for (let i = 0; i < 15; i++) await Promise.resolve();
};
function fixture(
  policy?: MessagePolicy,
  entry: (id: string) => import("@otk/protocol").IndexEntry | undefined = () =>
    undefined,
  entities?: ReturnType<typeof createEntityStateStore>,
  reportOperation?: OperationReportPort,
  projectReleased?: Parameters<typeof createTranscripts>[0]["projectReleased"],
  retainEntry?: (value: ReturnType<typeof target>) => () => void,
) {
  const time = clock();
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  let onNextRequest: ((request: (typeof requests)[number]) => void) | undefined;
  const subscriptions = new Set<string>();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: policy });
  connection.send = (frame) => {
    if (frame.t !== "request") return;
    requests.push(frame);
    const notify = onNextRequest;
    onNextRequest = undefined;
    notify?.(frame);
  };
  Object.defineProperty(connection, "connected", {
    configurable: true,
    get: () => true,
  });
  connectRequests(connection.rpc);
  connection.subscribe = (id, enabled) => {
    if (enabled) subscriptions.add(id);
    else subscriptions.delete(id);
  };
  const options = {
    connection: () => connection,
    entry: (_sidecar: string, id: string) => entry(id),
    clock: time.value,
    entities: entities ? () => entities : undefined,
    reportOperation,
    projectReleased,
    retainEntry,
  };
  const owner = createTranscripts(options);
  const messages = (id: string, count = 80): Message[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `${id}-${String(i).padStart(3, "0")}`,
      sessionID: id,
      role: "user",
      time: { created: i },
      parts: [],
    }));
  const reply = async (index = 0, count = 80) => {
    const request = requests.splice(index, 1)[0];
    assert(request, "expected queued body read");
    const input = request.params as { sessionID: string; before?: string };
    replyRequest(
      connection.rpc,
      request,
      fixturePage(
        input.sessionID,
        messages(input.sessionID, count),
        input.before,
      ),
    );
    await turns();
  };
  return {
    owner,
    requests,
    waitForNextRequest() {
      assert(!onNextRequest, "already waiting for the next request");
      const next = Promise.withResolvers<(typeof requests)[number]>();
      onNextRequest = next.resolve;
      return next.promise;
    },
    reply,
    subscriptions,
    connection,
    time,
    messages,
    stop() {
      owner.stop();
      connection.rpc.close();
    },
  };
}
const policy = {
  ...fixtureMessagePolicy,
  coolms: 100,
  recoveryconcurrency: 2,
  recoverypending: 128,
  preloadms: 30,
  concurrency: 4,
};

Deno.test("openedReleased keeps selection and releases only real invalidation", () => {
  for (const selected of [false, true]) {
    for (const deleted of [false, true]) {
      for (const refused of [false, true]) {
        for (const projectReleased of [false, true]) {
          assertEquals(
            openedReleased({ selected, deleted, refused, projectReleased }),
            !selected && (deleted || refused || projectReleased),
          );
        }
      }
    }
  }
});

for (
  const drop of [
    "project",
    "deletion",
    "refusal",
    "principal",
    "server",
    "stop",
  ] as const
) {
  Deno.test(`opened entry lease survives offscreen reselection and releases once on ${drop}`, async () => {
    let released = false, deleted = false;
    const leases: { id: string; releases: number }[] = [];
    const f = fixture(
      policy,
      (id) =>
        deleted
          ? {
            id,
            deleted: { at: 2, how: "otk" },
          } as import("@otk/protocol").IndexEntry
          : undefined,
      undefined,
      undefined,
      () => released,
      (value) => {
        const lease = { id: value.sessionID, releases: 0 };
        leases.push(lease);
        return () => lease.releases++;
      },
    );
    const a = target("a");
    const welcome = (principal: string) =>
      f.owner.receive("server", {
        t: "welcome",
        messages: policy,
        requests: { ...fixtureRequests(), principal },
      } as never, true);
    try {
      welcome("first");
      f.owner.setDemand({ sessions: [], previewSelected: a });
      f.owner.setDemand({ sessions: [a], selected: a });
      while (f.requests.length) await f.reply(0, 1);
      f.owner.setDemand({ sessions: [] });
      f.time.advance(101);
      f.owner.setDemand({ sessions: [a], selected: a });
      f.owner.setDemand({ sessions: [] });
      assertEquals(leases, [{ id: "a", releases: 0 }]);
      switch (drop) {
        case "project":
          released = true;
          f.owner.projectsChanged("server");
          f.owner.projectsChanged("server");
          break;
        case "deletion":
          deleted = true;
          f.owner.receive("server", {
            t: "index.snapshot",
            rev: 1,
            entries: [],
          }, true);
          break;
        case "refusal": {
          const read = f.owner.get(a)!.refetch();
          const request = f.requests.shift()!;
          replyRequest(
            f.connection.rpc,
            request,
            undefined,
            fixtureFailure("session.missing"),
          );
          await read;
          await turns();
          break;
        }
        case "principal":
          welcome("second");
          break;
        case "server":
          f.owner.removeServer("server");
          break;
        case "stop":
          f.owner.stop();
          break;
      }
      assertEquals(leases, [{ id: "a", releases: 1 }]);
      assertEquals(f.subscriptions.has("a"), false);
      f.owner.stop();
      f.owner.removeServer("server");
      assertEquals(leases, [{ id: "a", releases: 1 }]);
    } finally {
      f.stop();
    }
  });
}

for (const preview of [false, true]) {
  Deno.test(`principal replacement renews the ${preview ? "preview" : "selected"} entry lease`, async () => {
    const releases: number[] = [];
    const f = fixture(
      policy,
      undefined,
      undefined,
      undefined,
      undefined,
      () => {
        const index = releases.push(0) - 1;
        return () => releases[index]++;
      },
    );
    const a = target("a");
    const demand = preview
      ? { sessions: [], previewSelected: a }
      : { sessions: [a], selected: a };
    const welcome = (principal: string) =>
      f.owner.receive("server", {
        t: "welcome",
        messages: policy,
        requests: { ...fixtureRequests(), principal },
      } as never, true);
    try {
      welcome("first");
      f.owner.setDemand({ sessions: [a], selected: a });
      while (f.requests.length) await f.reply(0, 1);
      f.owner.setDemand(demand);
      assertEquals(f.requests, []);
      welcome("second");
      assertEquals(releases, [1, 0]);
      f.owner.setDemand(demand);
      assertEquals(releases, [1, 0]);
      f.owner.stop();
      assertEquals(releases, [1, 1]);
    } finally {
      f.stop();
    }
  });
}

Deno.test("preview-only selection waits for the catalog without admitting a body read", async () => {
  const f = fixture(policy);
  const a = target("a");
  try {
    f.owner.setDemand({ sessions: [], previewSelected: a });
    await turns();
    assertEquals(f.requests, []);
    assertEquals(f.subscriptions.size, 0);
    f.owner.setDemand({ sessions: [a], selected: a });
    assertEquals(f.requests.length, 1);
    assertEquals(f.subscriptions.has("a"), true);
  } finally {
    f.stop();
  }
});

Deno.test("abandoned preview-only selection takes no entry lease or later body read", async () => {
  const leases: string[] = [];
  const f = fixture(
    policy,
    undefined,
    undefined,
    undefined,
    undefined,
    (value) => {
      leases.push(value.sessionID);
      return () => leases.push(`released:${value.sessionID}`);
    },
  );
  const a = target("a");
  try {
    f.owner.setDemand({ sessions: [], previewSelected: a });
    await turns();
    assertEquals(f.requests, []);
    assertEquals(f.subscriptions.size, 0);
    f.owner.setDemand({ sessions: [] });
    f.owner.projectsChanged("server");
    f.owner.setDemand({ sessions: [] });
    await turns();
    assertEquals(f.requests, []);
    assertEquals(f.subscriptions.size, 0);
    assertEquals(f.owner.get(a), undefined);
    assertEquals(leases, []);
  } finally {
    f.stop();
  }
});

Deno.test("preview-only selection keeps an already-held body unchanged", async () => {
  const leases: number[] = [];
  const f = fixture(
    policy,
    undefined,
    undefined,
    undefined,
    undefined,
    () => {
      const index = leases.push(0) - 1;
      return () => leases[index]++;
    },
  );
  const a = target("a");
  try {
    f.owner.setDemand({ sessions: [a], selected: a });
    await f.reply(0, 1);
    const transcript = f.owner.get(a)!;
    const row = transcript.state.messagesByID["a-000"];
    f.owner.setDemand({ sessions: [], previewSelected: a });
    assertEquals(transcript.state.temperature, "screen");
    assertEquals(transcript.state.messageIDs, ["a-000"]);
    assertStrictEquals(transcript.state.messagesByID["a-000"], row);
    assertEquals(f.requests, []);
    assertEquals(f.subscriptions.has("a"), true);
    f.owner.projectsChanged("server");
    assertEquals(leases, [0]);
    assertStrictEquals(transcript.state.messagesByID["a-000"], row);
    assertEquals(f.requests, []);
    f.owner.setDemand({ sessions: [] });
    f.time.advance(101);
    assertEquals(transcript.state.temperature, "warm");
    assertStrictEquals(transcript.state.messagesByID["a-000"], row);
    assertEquals(f.subscriptions.has("a"), true);
    assertEquals(leases, [0]);
    f.owner.stop();
    assertEquals(leases, [1]);
  } finally {
    f.stop();
  }
});

Deno.test("project release is read only after selected demand is left", () => {
  const queried: string[] = [];
  const f = fixture(policy, undefined, undefined, undefined, (target) => {
    queried.push(target.sessionID);
    return false;
  });
  const a = target("a");
  try {
    f.owner.setDemand({ sessions: [], previewSelected: a });
    f.owner.setDemand({ sessions: [a], selected: a });
    assertEquals(queried, []);
    f.owner.setDemand({ sessions: [] });
    assertEquals(queried, ["a"]);
  } finally {
    f.stop();
  }
});

Deno.test("project release keeps selected history until left and removes inactive scope warmth", async () => {
  let released = false;
  const f = fixture(
    policy,
    undefined,
    undefined,
    undefined,
    (t) => released && t.sessionID === "a",
  );
  const aTarget = target("a");
  const demand = { scope: scope(), sessions: [aTarget], selected: aTarget };
  try {
    f.owner.setDemand(demand);
    while (f.requests.length) await f.reply();
    const a = f.owner.get(aTarget)!;
    const ids = [...a.state.messageIDs];
    released = true;
    f.owner.setDemand(demand);
    f.owner.projectsChanged("server");
    assertEquals(a.state.temperature, "screen");
    assertEquals(a.state.messageIDs, ids);
    f.owner.setDemand({ scope: scope("/b"), sessions: [] });
    assertEquals(a.state.temperature, "cold");
    assertEquals(a.state.messageIDs, []);
    released = false;
    f.owner.interact(scope());
    assertEquals(a.state.temperature, "cold");
    assertEquals(f.subscriptions.size, 0);
    assertEquals(f.requests, []);
  } finally {
    f.stop();
  }
});

Deno.test("projectsChanged releases only that server's offscreen bodies and preserves local input and anchor", async () => {
  let released = false;
  const f = fixture(policy, undefined, undefined, undefined, () => released);
  const aTarget = target("a");
  const anchor = { key: "a-070", offset: 21, messageID: "a-070" };
  const drafts = createDrafts();
  const draftKey = sessionKey("server", "a");
  const draft = drafts.writer(draftKey)({
    input: "unsent composer draft",
    chips: [],
    mode: "normal",
  });
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [aTarget],
      selected: aTarget,
    });
    while (f.requests.length) await f.reply();
    const a = f.owner.get(aTarget)!;
    a.interaction.anchor(anchor);
    for (const phase of ["pending", "failed"] as const) {
      a.send!({
        intent: { clientID: "tab", key: phase },
        message: {
          id: phase,
          sessionID: "a",
          role: "user",
          time: { created: 90 },
          parts: [],
        },
        phase,
      });
    }
    const input = a.projection.entry("pending")!.send;
    f.owner.setDemand({ scope: scope("/b"), sessions: [] });
    released = true;
    const owner = f.owner;
    owner.projectsChanged("other");
    assertEquals(a.state.temperature, "warm");
    owner.projectsChanged("server");
    assertEquals(a.state.temperature, "cold");
    assertEquals(a.state.messageIDs, ["pending", "failed"]);
    assertEquals(a.projection.entry("pending")!.send, input);
    assertEquals(a.projection.entry("failed")!.send?.phase, "failed");
    assertEquals(a.interaction.anchor(), anchor);
    assertStrictEquals(drafts.current(draftKey), draft);
    assertEquals(f.subscriptions.has("a"), false);
    released = false;
    f.owner.setDemand({
      scope: scope(),
      sessions: [aTarget],
      selected: aTarget,
    });
    assertEquals(a.state.temperature, "screen");
    assertEquals(f.subscriptions.has("a"), true);
    while (f.requests.length) await f.reply();
    assert(a.state.messageIDs.includes("a-079"));
    assertEquals(a.projection.entry("pending")!.send?.phase, "pending");
    assertEquals(a.interaction.anchor(), anchor);
  } finally {
    f.stop();
  }
});

Deno.test("out-of-view canonical retention warms before selection and survives cooling and stale evidence", async () => {
  const states: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => states });
  const f = fixture(policy, undefined, entities);
  f.owner.attachServer("server");
  const session = target("away"), k = entityKey("session", session.sessionID);
  const verdict = (state: EntityState["state"]) => {
    states[k] = presentedEntity("session", session.sessionID, state);
    entities.observe([k], "live");
  };
  try {
    verdict("finished");
    await turns();
    const transcript = f.owner.get(session);
    assert(transcript, "eligible session outside the view must start warming");
    while (f.requests.length) await f.reply();
    const tail = f.messages("away").slice(-50).map((m) => m.id);
    assertEquals(transcript.state.messageIDs, tail);
    const retained = transcript.state.messagesByID[tail[0]];
    entities.stale(true);
    verdict("none");
    f.time.advance(200);
    await turns();
    assertEquals(transcript.state.temperature, "warm");
    assertEquals(transcript.state.messageIDs, tail);
    verdict("finished");
    entities.stale(false);
    f.owner.setDemand({ selected: session, sessions: [session] });
    verdict("none");
    await turns();
    assertEquals(transcript.state.temperature, "screen");
    assertStrictEquals(transcript.state.messagesByID[tail[0]], retained);
    assertEquals(f.requests.length, 0);
    f.owner.setDemand({ sessions: [] });
    await turns();
    assertEquals(transcript.state.temperature, "warm");
    assertEquals(transcript.state.messageIDs, tail);
    assertStrictEquals(transcript.state.messagesByID[tail[0]], retained);
    assertEquals(f.subscriptions.has(session.sessionID), true);
  } finally {
    f.stop();
    entities.stop();
  }
});

Deno.test("canonical blocked and failed sessions stay warm outside the selected project", async () => {
  const states: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => states });
  const f = fixture(policy, undefined, entities);
  const current = target("open"), remote = target("other-project");
  const key = entityKey("session", remote.sessionID);
  const publish = async (state: EntityState["state"], failed = false) => {
    states[key] = {
      ...presentedEntity("session", remote.sessionID, state),
      ...(failed ? { terminal: 123, outcome: "failed" } : {}),
    };
    entities.observe([key], "live");
    await turns();
  };
  try {
    f.owner.attachServer("server");
    f.owner.setDemand({ selected: current, sessions: [current] });
    while (f.requests.length) await f.reply();
    await publish("blocked");
    const transcript = f.owner.get(remote);
    assert(transcript, "blocked verdict warms an identity outside view demand");
    assert(f.owner.get(current));
    while (f.requests.length) await f.reply();
    const tail = f.messages(remote.sessionID).slice(-50).map(({ id }) => id);
    assertEquals(transcript.state.temperature, "warm");
    assertEquals(transcript.state.messageIDs, tail);
    // An unseen terminal failure is a canonical blocked verdict, not a new
    // retention verdict. Resolving the native input cannot release its body.
    await publish("blocked", true);
    assertStrictEquals(f.owner.get(remote), transcript);
    assertEquals(f.requests.length, 0);
    assertEquals(transcript.state.messageIDs, tail);
    await publish("none", true);
    f.time.advance(200);
    await turns();
    assertEquals(transcript.state.messageIDs, []);
    assertEquals(f.subscriptions.has(remote.sessionID), false);
    assertEquals(f.owner.get(current)?.state.temperature, "screen");
  } finally {
    f.stop();
    entities.stop();
  }
});

Deno.test("a retained transcript keeps its last reading range after viewport detach", async () => {
  const active = target("reading"),
    key = entityKey("session", active.sessionID);
  const entities = createEntityStateStore({
    read: () => ({
      [key]: presentedEntity("session", active.sessionID, "working"),
    }),
  });
  const f = fixture(policy, undefined, entities);
  try {
    f.owner.attachServer("server");
    f.owner.setDemand({ selected: active, sessions: [active] });
    await turns();
    while (f.requests.length) await f.reply(0, 100);
    const transcript = f.owner.get(active)!;
    // Acquire older source through the same history path as the viewport.
    while (!transcript.state.exhausted) {
      const history = transcript.older();
      while (f.requests.length) await f.reply(0, 100);
      await history;
    }
    const drift = "reading-013";
    const first = "reading-011", last = "reading-015";
    const saved = transcript.state.messagesByID[drift];
    const outsideViewport = transcript.state.messagesByID["reading-019"];
    assert(saved);
    assert(outsideViewport);
    transcript.viewport({ first, last });
    transcript.interaction.anchor({ key: first, offset: 21, messageID: first });
    transcript.viewport(undefined);
    f.owner.setDemand({ sessions: [] });
    while (f.requests.length) await f.reply(0, 100);
    f.time.advance(200);
    assertEquals(transcript.state.temperature, "warm");
    assertStrictEquals(transcript.state.messagesByID[drift], saved);
    assertStrictEquals(
      transcript.state.messagesByID["reading-019"],
      outsideViewport,
    );
    f.owner.setDemand({ selected: active, sessions: [active] });
    assertStrictEquals(transcript.state.messagesByID[drift], saved);
    assertEquals(f.requests.length, 0);
  } finally {
    f.stop();
    entities.stop();
  }
});

const replayCases = {
  crossLifetime:
    "fences retired epoch before current marker and reserves older history",
  afterMarker: "rejects retired epoch after current marker",
  resultOnly: "rejects retired epoch with result only",
  staleMarker: "rejects retired epoch before a stale request's marker",
  gap: "rejects a same-epoch gap before current marker",
};
for (const [scenario, name] of Object.entries(replayCases)) {
  Deno.test(`out-of-view newest replay ${name}`, async () => {
    const states: Record<string, EntityState> = {};
    const entities = createEntityStateStore({ read: () => states });
    const reports: OperationReport[] = [];
    const f = fixture(policy, undefined, entities, (report) => {
      reports.push(report);
    });
    const session = target("away"), { sidecarId, sessionID } = session;
    const key = entityKey("session", sessionID);
    const verdict = async (state: EntityState["state"]) => {
      states[key] = presentedEntity("session", sessionID, state);
      entities.observe([key], "live");
      await turns();
    };
    const takeRead = (before?: string) => {
      assertEquals(f.requests.length, 1);
      const request = f.requests.shift()!;
      assertEquals(request.method, "session.messages");
      assertEquals(
        request.params,
        before === undefined ? { sessionID } : { sessionID, before },
      );
      return request;
    };
    const history = f.messages(sessionID, MESSAGE_PAGE_SIZE + 2);
    const latest = history.at(-1)!;
    const fresh = {
      ...latest,
      id: "fresh-live",
      time: { created: latest.time.created + 1 },
    };
    const retired = { ...fresh, id: "retired-live" };
    const page = fixturePage(sessionID, history, undefined, undefined, {
      epoch: "fresh",
      seq: 1,
    });
    const liveClock = { ...page.clock, seq: page.clock.seq + 1 };
    const pendingLoad = (request: FixtureRequest): LoadCoverage => ({
      id: request.ref.key,
      scope: { kind: "session-messages", sessionID },
      boundary: { kind: "page", limit: MESSAGE_PAGE_SIZE },
      generation: "pending",
      revision: 0,
      state: "loading",
    });
    const chunk = (
      request: FixtureRequest,
      load: LoadCoverage,
      body: typeof page | null,
    ) =>
      f.owner.receive(sidecarId, {
        t: "load.chunk",
        request: request.ref,
        epoch: f.connection.viewEpoch,
        load,
        data: { kind: "message-page", page: body },
      }, true);
    const marker = (request: FixtureRequest) =>
      chunk(request, pendingLoad(request), null);
    const content = (clock: typeof page.clock, message: Message) =>
      f.owner.receive(sidecarId, {
        t: "content",
        sessionID,
        clock,
        event: { op: "message.upsert", message },
      }, true);
    const retiredContent = () => content({ epoch: "retired", seq: 1 }, retired);
    try {
      f.owner.attachServer(sidecarId);
      await verdict("working");
      const transcript = f.owner.get(session);
      assert(transcript);
      assertEquals(transcript.state.temperature, "warm");
      assert(f.subscriptions.has(sessionID));
      const first = takeRead();
      await verdict("none");
      assertEquals(transcript.state.temperature, "cold");
      assert(!f.subscriptions.has(sessionID));
      await verdict("working");
      assertEquals(transcript.state.temperature, "warm");
      assert(f.subscriptions.has(sessionID));
      const newest = takeRead();
      assert(first.ref.key !== newest.ref.key);

      // The sidecar emits rev 0 before reading the page. Frames already sent
      // for the retired subscription may arrive before that matching marker.
      switch (scenario) {
        case "crossLifetime":
          marker(first);
          retiredContent();
          marker(newest);
          content(liveClock, fresh);
          break;
        case "afterMarker":
          marker(newest);
          retiredContent();
          break;
        case "resultOnly":
          retiredContent();
          break;
        case "staleMarker":
          retiredContent();
          marker(first);
          break;
        case "gap":
          // Even before the marker, matching-epoch events must be contiguous.
          content({ ...liveClock, seq: liveClock.seq + 1 }, fresh);
          marker(newest);
          break;
      }
      const load: LoadCoverage = {
        ...pendingLoad(newest),
        generation:
          `${page.version.generation}:${page.version.revision}:${page.clock.epoch}`,
        revision: 1,
      };
      const assertPendingReread = () => {
        assertEquals(transcript.state.loading, true);
        assertEquals(transcript.state.continuity, "loading");
        assertEquals(transcript.state.pageError, undefined);
        assertEquals(transcript.state.messageIDs, []);
        assertEquals(reports, []);
        return takeRead();
      };
      let reread: FixtureRequest | undefined;
      if (scenario !== "resultOnly") {
        chunk(newest, load, page);
        await turns();
        if (scenario === "crossLifetime") {
          assertEquals(transcript.state.loading, false);
          assertEquals(f.requests.length, 0, "coverage is not complete yet");
        } else {
          // D139, approved under D136: supersession does not wait for coverage.
          reread = assertPendingReread();
        }
      }
      replyRequest(f.connection.rpc, newest, {
        ...page,
        load: { ...load, revision: 2, state: "complete" },
      });
      await turns();

      if (scenario !== "crossLifetime") {
        const replacement = reread ?? assertPendingReread();
        assert(replacement.ref.key !== newest.ref.key);
        assertEquals(f.requests.length, 0);
        replyRequest(
          f.connection.rpc,
          replacement,
          fixturePage(sessionID, [fresh], undefined, undefined, liveClock),
        );
        await turns();
        assertEquals(transcript.state.continuity, "ready");
        assertEquals(transcript.state.pageError, undefined);
        assertEquals(transcript.state.messageIDs, [fresh.id]);
        assertEquals(transcript.state.messagesByID[retired.id], undefined);
        assertEquals(reports, []);
        assertEquals(f.requests.length, 0);
        return;
      }
      assertEquals(transcript.state.continuity, "ready");
      assertEquals(transcript.state.load?.state, "complete");
      assertEquals(transcript.state.clock, liveClock);
      assertEquals(
        transcript.state.messageIDs,
        [...page.items, fresh].map(({ id }) => id),
      );
      assertEquals(transcript.state.messagesByID[fresh.id], fresh);
      assertEquals(transcript.state.messagesByID[retired.id], undefined);
      assert(page.older);
      const older = takeRead(page.older);
      replyRequest(
        f.connection.rpc,
        older,
        fixturePage(sessionID, history, page.older, undefined, page.clock),
      );
      await turns();
      assertEquals(transcript.state.exhausted, true);
      assertEquals(
        transcript.state.messageIDs,
        [...history, fresh].map(({ id }) => id),
      );
      assertEquals(f.requests.length, 0);
    } finally {
      f.stop();
      entities.stop();
    }
  });
}

Deno.test("response recovery reports one unavailable episode per message", async () => {
  const reports: string[] = [], retired: string[] = [];
  const f = fixture(policy, undefined, undefined, (report) => {
    const note = operationFailureNote(report);
    assert(note);
    assertEquals(note.operation?.sessionID, "a");
    assertEquals(
      notificationFailure(note)?.heading,
      "Refreshing response failed",
    );
    reports.push(note.id);
    return () => {
      retired.push(note.id);
    };
  });
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply(0, 1);
    const transcript = f.owner.get(target("a"))!;
    const messageID = "a-000";
    let seq = 0;
    const receive = (
      partID: string,
      generation: number,
      state: "recovering" | "unavailable" | "ready",
    ) =>
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock: { epoch: "fixture", seq: ++seq },
        event: { op: "stream.recovery", messageID, partID, generation, state },
      }, true);
    const snapshot = async (generation: number) => {
      const pending = transcript.refetch();
      const request = f.requests.shift();
      assert(request);
      const page = fixturePage("a", f.messages("a", 1));
      page.from = page.clock = { epoch: "fixture", seq };
      page.recovering = ["text", "reasoning"].map((partID) => ({
        messageID,
        partID,
        generation,
        state: "unavailable" as const,
      }));
      replyRequest(f.connection.rpc, request, page);
      await pending;
    };

    receive("text", 1, "recovering");
    assertEquals(reports.length, 0);
    receive("text", 1, "unavailable");
    receive("reasoning", 1, "unavailable");
    receive("text", 1, "unavailable");
    await snapshot(1);
    assertEquals(reports.length, 1);
    assertEquals(retired, []);

    receive("text", 2, "recovering");
    receive("text", 1, "unavailable");
    assertEquals(retired, [reports[0]]);
    assertEquals(reports.length, 1);
    receive("reasoning", 2, "recovering");
    receive("text", 2, "unavailable");
    receive("reasoning", 2, "unavailable");
    assertEquals(reports.length, 2);
    receive("text", 2, "ready");
    assertEquals(retired, [reports[0]]);
    receive("reasoning", 2, "ready");
    assertEquals(retired, reports);

    await snapshot(3);
    assertEquals(reports.length, 3);
    assertEquals(new Set(reports).size, 3);
    f.owner.stop();
    assertEquals(retired, reports);
  } finally {
    f.stop();
  }
});

Deno.test("activity disclosure intent outlives step removal but not deletion of the reply", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    let seq = 0;
    const apply = (event: ContentOp) =>
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock: { epoch: "fixture", seq: ++seq },
        event,
      }, true);
    const step: Message = {
      id: "first",
      sessionID: "a",
      role: "assistant",
      replyTo: "a-079",
      model: { provider: "test", model: "test" },
      agent: "build",
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      time: { created: 80 },
      parts: [],
    };
    apply({ op: "message.upsert", message: step });
    apply({ op: "message.upsert", message: { ...step, id: "last" } });
    const transcript = f.owner.get(target("a"))!;
    const key = transcript.projection.entry(step.id)!.key;
    const disclosure = transcript.interaction.disclosure(
      "activity",
      key,
      transcript.interaction.generation(key),
    );
    disclosure.set(true);
    apply({ op: "message.remove", messageID: step.id });
    assertEquals(disclosure.value(), true);
    apply({ op: "message.remove", messageID: "last" });
    assertEquals(disclosure.value(), undefined);
    apply({ op: "message.upsert", message: step });
    disclosure.set(true);
    assertEquals(
      transcript.interaction.disclosure(
        "activity",
        key,
        transcript.interaction.generation(key),
      ).value(),
      undefined,
    );
  } finally {
    f.stop();
  }
});

for (
  const replacement of [
    "same",
    "epoch",
    "generation",
    "revision",
    "complete",
  ] as const
) {
  Deno.test(`newest page reconciles acquired history under ${replacement} authority`, async () => {
    const f = fixture(policy);
    try {
      f.owner.setDemand({
        scope: scope(),
        sessions: [target("a")],
        selected: target("a"),
      });
      await f.reply();
      await f.reply();
      const transcript = f.owner.get(target("a"))!;
      const visible = transcript.state.messagesByID["a-060"];
      assert(visible);
      const boundary = {
        turnID: visible.id,
        firstID: visible.id,
        lastID: visible.id,
        complete: true,
      };
      transcript.projection.boundaries([boundary]);
      const recovery = {
        messageID: visible.id,
        partID: "source",
        generation: 1,
        state: "unavailable" as const,
      };
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock: { epoch: "fixture", seq: 1 },
        event: { op: "stream.recovery", ...recovery },
      }, true);
      assertEquals(transcript.state.recovering, [recovery]);
      const publications: boolean[] = [];
      const release = transcript.subscribe((state) =>
        publications.push(!!state.messagesByID[visible.id])
      );
      const work = transcript.refetch();
      const request = f.requests.shift()!;
      const messages = replacement === "complete"
        ? f.messages("a", 5)
        : f.messages("a");
      const page = fixturePage("a", messages);
      page.from = page.clock = { epoch: "fixture", seq: 1 };
      if (replacement === "same") {
        page.items = page.items.filter((message) => message.id !== "a-075");
      }
      if (replacement === "epoch") {
        page.from = page.clock = { epoch: "new", seq: 0 };
      }
      if (replacement === "revision") page.version.revision++;
      if (replacement === "generation") page.version.generation++;
      replyRequest(f.connection.rpc, request, page);
      await work;
      await turns();
      release();
      if (replacement === "same") {
        assert(publications.length > 0);
        assert(
          publications.every(Boolean),
          "no accepted publication may drop materialized history outside page coverage",
        );
        assertEquals(transcript.state.messagesByID[visible.id], visible);
        assertEquals(transcript.projection.boundary(visible.id), boundary);
        assertEquals(transcript.state.recovering, [recovery]);
        assertEquals(
          transcript.state.messagesByID["a-075"],
          undefined,
          "absence inside the replacement's covered suffix is authoritative",
        );
        f.owner.receive("server", {
          t: "content",
          sessionID: "a",
          clock: { epoch: "fixture", seq: 2 },
          event: { op: "message.remove", messageID: visible.id },
        }, true);
        assertEquals(transcript.state.messagesByID[visible.id], undefined);
      } else if (replacement === "complete") {
        assertEquals(transcript.state.messagesByID[visible.id], undefined);
      } else {
        assert(publications.length > 0 && publications.every(Boolean));
        assertStrictEquals(transcript.state.messagesByID[visible.id], visible);
      }
    } finally {
      f.stop();
    }
  });
}

Deno.test("refetch reacquires older source after a same-version clock gap", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    const visible = a.state.messagesByID["a-060"];
    assert(visible);
    const messages = f.messages("a");
    messages[60].parts = [{
      id: "edited",
      kind: "text",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: "edited" }] }],
    }];
    const page = (before?: string) =>
      fixturePage("a", messages, before, undefined, {
        epoch: "fixture",
        seq: 40,
      });
    const refetch = a.refetch();
    replyRequest(f.connection.rpc, f.requests.shift()!, page());
    await refetch;
    assertStrictEquals(a.state.messagesByID["a-060"], visible);

    assertEquals(a.prepareSource?.("a-060", (part) => part.id), undefined);
    assertEquals(a.residentSource?.("a-060", (part) => part.id), undefined);
    const olderWork = a.older();
    const older = f.requests.shift()!;
    assertEquals((older.params as { before?: string }).before, "fixture:70");
    const nextRequest = f.waitForNextRequest();
    replyRequest(f.connection.rpc, older, page("fixture:70"));
    const next = await Promise.race([
      nextRequest,
      olderWork.then(() => undefined),
    ]);
    assert(next, "older batch finished without requesting the next page");
    assertEquals(next.method, "session.messages");
    assertEquals(next.params, { sessionID: "a", before: "fixture:60" });
    assertStrictEquals(f.requests.shift(), next);
    replyRequest(f.connection.rpc, next, page("fixture:60"));
    await olderWork;
    assertEquals(a.residentSource?.("a-060", (part) => part.id), "edited");
    assertEquals(a.state.messagesByID["a-060"].parts[0].id, "edited");
    assertEquals(a.state.pageError, undefined);
    assertEquals(f.requests.length, 0);
  } finally {
    f.stop();
  }
});

Deno.test("older-page Retry reads the same cursor without refreshing the head", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    const retained = [...a.state.messageIDs];
    const cursor = a.state.olderCursor;
    assert(cursor);
    const read = a.older();
    const failed = f.requests.shift()!;
    assertEquals(failed.params, { sessionID: "a", before: cursor });
    replyRequest(
      f.connection.rpc,
      failed,
      undefined,
      fixtureFailure("unavailable"),
    );
    await read;
    assertEquals(a.state.messageIDs, retained);
    const feedback = sessionFailurePlacement({
      target: target("a"),
      transcript: a.state,
      pageFailure: a.state.pageError,
      retry: () => void a.refetch(),
    }).earlierPage;
    const retry = feedback?.action;
    assert(retry);
    void retry.run();
    assertEquals(f.requests.map((r) => r.params), [failed.params]);
    await f.reply();
    assert(a.state.messageIDs.length > retained.length);
    assertEquals(a.state.pageError, undefined);
  } finally {
    f.stop();
  }
});

Deno.test("refetch reads every missing page before joining a disjoint range", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    const a = f.owner.get(target("a"))!;
    while (f.requests.length) await f.reply();
    assert(a.state.messagesByID["a-060"]);
    const seen: string[][] = [];
    const release = a.subscribe((state) => seen.push([...state.messageIDs]));
    const refetch = a.refetch();
    await f.reply(0, 110);
    await refetch;
    const ids = f.messages("a", 110).map((m) => m.id);
    assertEquals(seen.find((rows) => rows.includes("a-109")), [
      ...ids.slice(60, 80),
      ...ids.slice(100),
    ]);
    for (const before of [100, 90, 80]) {
      assertEquals(
        (f.requests[0]?.params as { before?: string })?.before,
        `fixture:${before}`,
      );
      await f.reply(0, 110);
    }
    release();
    assertEquals(a.state.messageIDs, ids.slice(60));
  } finally {
    f.stop();
  }
});

Deno.test("native overlap preserves the acquired frontier when the head cursor shifts", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    const work = a.refetch();
    // Newest 75..84 overlaps 70..79 without repeating its cursor (70).
    await f.reply(0, 85);
    await work;
    assertEquals(
      a.state.messageIDs,
      f.messages("a", 85).slice(60).map((m) => m.id),
    );
    assertEquals(a.state.olderCursor, "fixture:60");
    assertEquals(f.requests.length, 0);
  } finally {
    f.stop();
  }
});

for (const boundary of ["baseline", "projection"]) {
  Deno.test(`content ${boundary} exceptions preserve their reason and reacquire canonical authority`, async () => {
    const f = fixture(policy);
    try {
      f.owner.setDemand({
        scope: scope(),
        sessions: [target("a")],
        selected: target("a"),
      });
      await f.reply();
      await f.reply();
      const transcript = f.owner.get(target("a"))!;
      const message = {
        ...f.messages("a")[79],
        id: "new",
        time: { created: 80 },
      };
      const reason = `deliberate ${boundary} failure`;
      if (boundary === "baseline") {
        Object.defineProperty(message, "parts", {
          get() {
            throw new Error(reason);
          },
        });
      } else {
        transcript.projection.apply = () => {
          throw new Error(reason);
        };
      }
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        event: { op: "message.upsert", message },
        clock: { epoch: "fixture", seq: 1 },
      }, true);
      assertEquals(transcript.state.continuity, "missing");
      assertEquals(
        transcript.deliveryDiagnostics?.get("a").last?.reason,
        reason,
      );
      assertEquals(
        transcript.deliveryDiagnostics?.get("a").last?.state,
        "projection-error",
      );
      assertEquals(transcript.deliveryDiagnostics?.get("a").accepted?.seq, 0);
    } finally {
      f.stop();
    }
  });
}

for (const edge of ["pending", "settled"] as const) {
  Deno.test(`Bootstrap reuses ${edge} attention proof and retries only failures`, async () => {
    const f = fixture(policy);
    f.connection.supports = (capability) =>
      capability === "permissions" || capability === "questions";
    const bootstrap = () =>
      f.owner.receive("server", { t: "bootstrap.complete" }, true);
    try {
      f.owner.setDemand({
        scope: scope(),
        sessions: [target("a")],
        selected: target("a"),
      });
      const [permission, question] = f.requests.splice(0, 2);
      assertEquals([permission.method, question.method], [
        "permission.list",
        "question.list",
      ]);
      if (edge === "pending") {
        bootstrap();
        assertEquals(f.requests.map(({ method }) => method), [
          "session.messages",
        ]);
      }
      replyRequest(f.connection.rpc, permission, []);
      replyRequest(f.connection.rpc, question, undefined, fixtureFailure());
      await turns();
      if (edge === "settled") bootstrap();
      assertEquals(f.requests.map(({ method }) => method), [
        "session.messages",
        "question.list",
      ]);
      replyRequest(f.connection.rpc, f.requests.pop()!, []);
      await turns();
      bootstrap();
      assertEquals(f.requests.map(({ method }) => method), [
        "session.messages",
      ]);
    } finally {
      f.stop();
    }
  });
}

for (const lost of ["native", "transport"] as const) {
  Deno.test(`Bootstrap can recover permission inventory after ${lost} authority loss`, async () => {
    const f = fixture(policy);
    f.connection.supports = (capability) => capability === "permissions";
    // Keep transport resume pending so only the bootstrap trigger can read.
    f.connection.resumingTranscript = () => true;
    try {
      f.owner.setDemand({
        scope: scope(),
        sessions: [target("a")],
        selected: target("a"),
      });
      const first = f.requests.shift()!;
      assertEquals(first.method, "permission.list");
      replyRequest(f.connection.rpc, first, []);
      await turns();
      if (lost === "native") {
        f.owner.receive("server", {
          t: "harness",
          state: "reconnecting",
        }, true);
        f.owner.receive("server", { t: "harness", state: "connected" }, true);
      } else {
        f.owner.receive("server", {
          t: "welcome",
          protocol: 1,
          messages: policy,
          requests: fixtureRequests(),
          sidecar: {
            version: "test",
            build: "test",
            instance: "test",
            harness: { kind: "test", version: "test", url: "" },
          },
        }, true);
      }
      f.owner.receive("server", { t: "bootstrap.complete" }, true);
      assertEquals(
        f.requests.map(({ method }) => method),
        ["session.messages", "permission.list"],
      );
    } finally {
      f.stop();
    }
  });
}

Deno.test("failed reconnect inventory retains authority and local dismissal", async () => {
  const f = fixture(policy);
  f.connection.supports = (capability) => capability === "questions";
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    const question = { id: "retained", sessionID: "a", questions: [] };
    replyRequest(f.connection.rpc, f.requests.shift()!, [question]);
    await turns();
    await f.reply(0, 1);
    const parent = f.owner.get(target("a"))!;
    f.connection.attention.dismiss("question", question.id);
    f.owner.receive("server", { t: "harness", state: "reconnecting" }, true);
    f.owner.receive("server", { t: "harness", state: "connected" }, true);
    f.owner.receive("server", { t: "bootstrap.complete" }, true);
    const inventory = f.requests.shift()!;
    assertEquals(inventory.method, "question.list");
    replyRequest(
      f.connection.rpc,
      inventory,
      undefined,
      fixtureFailure("unavailable"),
    );
    await turns();
    assertEquals(parent.state.content.questions, [question]);
    assertEquals(f.connection.attention.questions("a", undefined, true), []);
    assert(parent.state.error);
  } finally {
    f.stop();
  }
});

Deno.test("child retirement updates the open parent without reacquiring its body", async () => {
  const entries = new Map<string, import("@otk/protocol").IndexEntry>([
    ["a", { id: "a", status: "idle" } as import("@otk/protocol").IndexEntry],
    [
      "child",
      {
        id: "child",
        parentID: "a",
        status: "idle",
      } as import("@otk/protocol").IndexEntry,
    ],
  ]);
  const f = fixture(policy, (id) => entries.get(id));
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const parent = f.owner.get(target("a"))!;
    f.owner.receive("server", {
      t: "content",
      sessionID: "child",
      event: {
        op: "question.upsert",
        request: { id: "orphan", sessionID: "child", questions: [] },
      },
    }, true);
    assertEquals(parent.state.content.questions.length, 1);
    entries.set("child", {
      ...entries.get("child")!,
      deleted: { at: 2, how: "provider" },
    });
    f.owner.receive("server", { t: "index.patch" } as never, true);
    assertEquals(parent.state.content.questions, []);
  } finally {
    f.stop();
  }
});

Deno.test("archive pages share canonical body admission without changing live paging or projection", async () => {
  const f = fixture({ ...policy, concurrency: 1 });
  try {
    const first = f.owner.snapshotPage(target("a"));
    const second = f.owner.snapshotPage(target("b"));
    await turns();
    assertEquals(
      f.requests.length,
      1,
      "archive demand uses the shared admission slot",
    );
    await f.reply();
    const page = await first;
    assertEquals(page.items.length, 10);
    assertEquals(f.requests.length, 1);
    await f.reply();
    await second;
    assertEquals(f.owner.get(target("a"))!.state.messageIDs, []);
    assertEquals(f.owner.get(target("b"))!.state.messageIDs, []);
    assertEquals(
      f.subscriptions.size,
      0,
      "detached archive pages do not create live subscriptions",
    );
  } finally {
    f.stop();
  }
});

Deno.test("archive page demand cannot survive its canonical transcript lifetime", async () => {
  const f = fixture(policy);
  try {
    const pending = f.owner.snapshotPage(target("a"));
    const rejected = assertRejects(() => pending, RequestReleased);
    await turns();
    f.owner.stop();
    await rejected;
  } finally {
    f.stop();
  }
});

Deno.test("Source cache replaces same-reference results when their canonical part changes", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    const update = (seq: number, data: string) =>
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock: { epoch: "fixture", seq },
        event: {
          op: "part.upsert",
          messageID: "a-079",
          part: {
            kind: "external",
            id: "source-part",
            name: "test",
            data,
            source: { kind: "record", ref: "opaque-ref" },
          },
        },
      }, true);
    update(1, "first");
    const read = async () => {
      // Exercise both the original Promise facade and its approved resource replacement.
      const result = a.nativeSource!("opaque-ref") as unknown;
      if (result instanceof Promise) return await result;
      const resource = result as {
        retain(): () => void;
        state: { state: string; value?: unknown };
        subscribe(fn: () => void): () => void;
      };
      const release = resource.retain();
      try {
        if (resource.state.state === "loading") {
          await new Promise<void>((resolve) => {
            const off = resource.subscribe(() => {
              if (resource.state.state !== "loading") {
                off();
                resolve();
              }
            });
          });
        }
        return resource.state.value;
      } finally {
        release();
      }
    };
    const first = read();
    await turns();
    const req = f.requests.find((r) => r.method === "source.get")!;
    assert(req);
    f.requests.splice(f.requests.indexOf(req), 1);
    replyRequest(f.connection.rpc, req, {
      kind: "record",
      preview: "first",
      bytes: 5,
      truncated: false,
    });
    await first;
    update(2, "second");
    const second = read();
    await turns();
    const next = f.requests.find((r) => r.method === "source.get");
    assert(
      next,
      "Changed canonical source must not reuse the old per-reference result",
    );
    replyRequest(f.connection.rpc, next, {
      kind: "record",
      preview: "second",
      bytes: 6,
      truncated: false,
    });
    assertEquals(await second, {
      kind: "record",
      preview: "second",
      bytes: 6,
      truncated: false,
    });
  } finally {
    f.stop();
  }
});

Deno.test("TranscriptOwner.toolDetail fetches collapsed tool parts via session.part and caches across re-expand", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 1 },
      event: {
        op: "part.upsert",
        messageID: "a-079",
        part: {
          kind: "tool",
          id: "tool-collapsed",
          call: {
            tool: "bash",
            callID: "c-1",
            status: "completed",
            command: "deno test",
            output: "",
            collapsed: true,
            detailBytes: 4096,
            time: { start: 1, end: 2 },
          },
        },
      },
    }, true);

    const detail = a.toolDetail!("a-079", "tool-collapsed");
    const release = detail.retain();
    await turns();
    const req = f.requests.find((r) => r.method === "session.part")!;
    assert(req, "expected session.part request on expand");
    assertEquals(req.params, {
      sessionID: "a",
      messageID: "a-079",
      partID: "tool-collapsed",
    });
    f.requests.splice(f.requests.indexOf(req), 1);
    replyRequest(f.connection.rpc, req, {
      part: {
        kind: "tool",
        id: "tool-collapsed",
        call: {
          tool: "bash",
          callID: "c-1",
          status: "completed",
          command: "deno test",
          output: "all 42 tests passed",
          time: { start: 1, end: 2 },
        },
      },
    });
    await turns();
    assertEquals(detail.state.state, "ready");
    if (detail.state.state === "ready" && detail.state.call.tool === "bash") {
      assertEquals(detail.state.call.output, "all 42 tests passed");
    }
    // Collapse and re-expand must serve from cache without another session.part RPC.
    release();
    const reexpand = a.toolDetail!("a-079", "tool-collapsed").retain();
    await turns();
    assertEquals(
      f.requests.filter((r) => r.method === "session.part").length,
      0,
    );
    reexpand();
  } finally {
    f.stop();
  }
});

Deno.test("tail readiness joins the newest baseline without traversing older history", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    const a = f.owner.get(target("a"))!;
    let ready = false;
    const work = a.latest().then(() => ready = true);
    await turns();
    assertEquals(ready, false);
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { before?: string }).before,
      undefined,
    );
    await f.reply();
    await work;
    await f.reply(); // Existing ten-message reserve, not a latest-intent read.
    assertEquals(a.state.messageIDs.length, 20);
    await a.latest();
    assertEquals(f.requests, [], "current live tail needs no new page");
    assertEquals(a.state.exhausted, false, "latest never drains history");
  } finally {
    f.stop();
  }
});

Deno.test("cancelling a tail waiter retires it without cancelling canonical recovery", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    const before = [...a.state.messageIDs];
    const publications: string[][] = [];
    const release = a.subscribe((state) =>
      publications.push([...state.messageIDs])
    );
    f.owner.receive(
      "server",
      { t: "welcome", messages: policy } as never,
      true,
    );
    const abort = new AbortController();
    const cancelled = a.latest(abort.signal);
    const rejected = assertRejects(() => cancelled, DOMException);
    const shared = a.latest();
    assertEquals(
      f.requests.length,
      1,
      "both waiters share reconnect's newest read",
    );
    abort.abort();
    await rejected;
    assertEquals(a.state.loading, true);
    await f.reply();
    await shared;
    while (f.requests.length) await f.reply();
    release();
    assert(publications.length > 0);
    assert(publications.every((ids) => before.every((id) => ids.includes(id))));
    assertEquals(
      a.state.messageIDs.length,
      20,
      "same-source recovery retains the acquired reserve",
    );
    assertEquals(a.state.continuity, "ready");
    assertEquals(f.requests, []);
  } finally {
    f.stop();
  }
});

Deno.test("tail readiness cannot cross a retired transcript lifetime", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    const a = f.owner.get(target("a"))!;
    const pending = a.latest();
    const rejected = assertRejects(() => pending, DOMException, "demand ended");
    a.stop();
    await rejected;
  } finally {
    f.stop();
  }
});

Deno.test("tail readiness waits through the disconnected interval before reconnect welcome", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    let connected = false, ready = false;
    Object.defineProperty(f.connection, "connected", {
      configurable: true,
      get: () => connected,
    });
    const pending = a.latest().then(() => ready = true);
    await turns();
    assertEquals(
      ready,
      false,
      "last-good content is not proof of a current live tail",
    );
    assertEquals(
      f.requests,
      [],
      "reconnect owns recovery, not a new older read",
    );
    connected = true;
    f.owner.receive(
      "server",
      { t: "welcome", messages: policy } as never,
      true,
    );
    await turns();
    assertEquals(ready, false, "welcome still requires the new baseline");
    await f.reply();
    await pending;
    while (f.requests.length) await f.reply();
    assertEquals(a.state.messageIDs.length, 20);
    assertEquals(f.requests, []);
  } finally {
    f.stop();
  }
});

Deno.test("tail readiness also waits for native link recovery and its current baseline", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    f.owner.receive("server", { t: "harness", state: "reconnecting" }, true);
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      event: { op: "stream.reconcile" },
    }, true);
    let ready = false;
    const pending = a.latest().then(() => ready = true);
    await turns();
    assertEquals(ready, false);
    f.owner.receive("server", { t: "harness", state: "connected" }, true);
    await turns();
    assertEquals(
      ready,
      false,
      "native link alone cannot replace newest-page authority",
    );
    await f.reply();
    await pending;
    while (f.requests.length) await f.reply();
    assertEquals(a.state.messageIDs.length, 20);
    assertEquals(f.requests, []);
  } finally {
    f.stop();
  }
});

Deno.test("late source events cannot backfill unrequested transcript history or retire its paging action", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const resource = f.owner.get(target("a"))!;
    assertEquals(resource.state.messageIDs.length, 20);
    const history = f.messages("a")[55];
    const receive = (message: Message, seq: number) =>
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock: { epoch: "fixture", seq },
        event: { op: "message.upsert", message },
      }, true);
    receive(history, 1);
    assertEquals(
      resource.state.messageIDs.length,
      20,
      "late history must await its requested page",
    );
    const known = {
      ...f.messages("a")[70],
      parts: [{
        kind: "text" as const,
        id: "updated",
        synthetic: false,
        blocks: [],
      }],
    };
    receive(known, 2);
    assertEquals(resource.state.messagesByID[known.id].parts, known.parts);
    const tail = { ...f.messages("a")[79], id: "a-080", time: { created: 80 } };
    receive(tail, 3);
    assertEquals(
      resource.state.messageIDs.length,
      21,
      "new live tail still advances after ignored source clocks",
    );
    const older = resource.older();
    const request = f.requests.shift()!;
    const page = fixturePage(
      "a",
      f.messages("a"),
      (request.params as { before?: string }).before,
    );
    replyRequest(f.connection.rpc, request, {
      ...page,
      from: { epoch: "fixture", seq: 3 },
      clock: { epoch: "fixture", seq: 4 },
      catchup: [{
        clock: { epoch: "fixture", seq: 4 },
        event: { op: "message.upsert", message: f.messages("a")[0] },
      }],
    });
    await turns();
    await older;
    assert(
      resource.state.messagesByID[history.id],
      "explicit paging still acquires the old source identity",
    );
    assertEquals(
      resource.state.messagesByID["a-000"],
      undefined,
      "older-page catchup must respect the same acquired-history boundary",
    );
  } finally {
    f.stop();
  }
});

Deno.test("warm transcripts reduce permission and question replacement before reselection without detail reads", async () => {
  const f = fixture(policy);
  f.connection.supports = (capability) =>
    capability === "permissions" || capability === "questions";
  try {
    f.owner.setDemand({ scope: scope(), sessions: [target("a")] });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    assertEquals(a.state.temperature, "warm");
    const permission: PermissionRequest = {
      id: "old-permission",
      sessionID: "a",
      kind: "bash",
      title: "Old command",
      detail: { kind: "bash", command: "old command" },
      patterns: ["old command"],
      alwaysPatterns: [],
      options: standardPermissionOptions,
      time: 1,
    };
    const question: QuestionRequest = {
      id: "old-question",
      sessionID: "a",
      questions: [],
    };
    const deliver = (event: ContentOp) =>
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        event,
      }, true);
    deliver({ op: "permission.upsert", request: permission });
    deliver({ op: "question.upsert", request: question });
    assertEquals(a.state.content.permissions, [permission]);
    assertEquals(a.state.content.questions, [question]);
    deliver({
      op: "permission.remove",
      requestID: permission.id,
      sessionID: "a",
    });
    deliver({ op: "question.remove", requestID: question.id, sessionID: "a" });
    const next = {
      ...permission,
      id: "new-permission",
      time: 2,
      detail: { kind: "bash" as const, command: "new command" },
    };
    deliver({ op: "permission.upsert", request: next });
    assertEquals(a.state.content.permissions, [next]);
    assertEquals(a.state.content.questions, []);
    assertEquals(
      f.requests,
      [],
      "Warm attention changes need no snapshot/detail read",
    );
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    assertEquals(
      a.state.content.permissions,
      [next],
      "Reselection cannot expose the previous approval target",
    );
  } finally {
    f.stop();
  }
});

Deno.test("form publication leaves the transcript clock and live reply intact", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    while (f.requests.length) await f.reply();
    const transcript = f.owner.get(target("a"))!;
    const form: FormRequest = {
      id: "form",
      owner: { kind: "session", sessionID: "a" },
      directory: "/a",
      title: "Plan approval",
      fields: [],
    };
    const receive = (event: ContentOp, seq?: number) =>
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        event,
        ...(seq === undefined ? {} : { clock: { epoch: "fixture", seq } }),
      }, true);
    receive({ op: "form.upsert", request: form });
    assertEquals(transcript.state.content.forms, [form]);
    receive({ op: "form.remove", requestID: form.id });
    assertEquals(transcript.state.content.forms, []);
    const message = {
      ...f.messages("a")[79],
      id: "a-080",
      time: { created: 80 },
    };
    receive({ op: "message.upsert", message }, 1);
    assertEquals(transcript.state.messagesByID[message.id], message);
    assertEquals(f.requests, []);
  } finally {
    f.stop();
  }
});

Deno.test("screen attention arriving before scoped ancestry reacquires the authoritative family list", async () => {
  const f = fixture(policy);
  f.connection.supports = (capability) => capability === "permissions";
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    const initial = f.requests.shift()!;
    assertEquals(initial.method, "permission.list");
    replyRequest(f.connection.rpc, initial, []);
    await turns();
    await f.reply(0, 1);
    assertEquals(f.requests, []);
    const request: PermissionRequest = {
      id: "pending-helper",
      sessionID: "not-yet-indexed",
      kind: "bash",
      title: "Helper action",
      detail: { kind: "bash", command: "printf probe" },
      patterns: ["printf probe"],
      alwaysPatterns: [],
      options: standardPermissionOptions,
      time: 1,
    };
    f.owner.receive("server", {
      t: "content",
      sessionID: request.sessionID,
      event: { op: "permission.upsert", request },
    }, true);
    await turns();
    assertEquals(f.requests.map((r) => [r.method, r.params]), [[
      "permission.list",
      { sessionID: "a" },
    ]]);
    replyRequest(f.connection.rpc, f.requests.shift()!, [request]);
    await turns();
    assertEquals(f.owner.get(target("a"))!.state.content.permissions, [
      request,
    ]);
    assertEquals(
      f.requests,
      [],
      "metadata ordering must not admit body reads or repeated inventories",
    );
  } finally {
    f.stop();
  }
});

Deno.test("transcript state publication never returns replacement state to a framework binding", () => {
  const f = fixture(policy), returned: unknown[] = [];
  const factory: StateFactory = <T extends object>(initial: T) => {
    const store = createState(initial);
    return {
      ...store,
      update(change: (draft: T) => void) {
        returned.push(change(store.state));
      },
    };
  };
  const owner = createTranscripts({
    connection: () => f.connection,
    entry: () => undefined,
    factory,
  });
  try {
    owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    assert(returned.length > 0);
    assertEquals(returned.every((value) => value === undefined), true);
  } finally {
    owner.stop();
    f.stop();
  }
});

Deno.test("selection alone opens a standalone transcript without supervision or scope", async () => {
  const f = fixture(policy);
  try {
    const selected = target("standalone");
    f.owner.setDemand({ sessions: [], selected });
    assertEquals([...f.subscriptions], [selected.sessionID]);
    await f.reply(0, 1);
    const t = f.owner.get(selected)!;
    assertEquals(t.state.temperature, "screen");
    assertEquals(t.state.messageIDs, ["standalone-000"]);
    f.owner.setDemand({ sessions: [] });
    assertEquals(t.state.temperature, "warm");
    assertEquals(t.state.messageIDs, ["standalone-000"]);
    assertEquals([...f.subscriptions], [selected.sessionID]);
  } finally {
    f.stop();
  }
});

Deno.test("transcripts wait for policy, synchronize the selected session alone, then share a four-read server ceiling across 251 sessions", async () => {
  const f = fixture();
  try {
    const sessions = Array.from({ length: 251 }, (_, i) => target(`s${i}`));
    f.owner.setDemand({ scope: scope(), sessions, selected: sessions[250] });
    assertEquals(f.requests.length, 0);
    f.owner.receive(
      "server",
      { t: "welcome", messages: policy } as never,
      true,
    );
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { sessionID: string }).sessionID,
      "s250",
    );
    assertEquals(f.owner.get(sessions[250])?.state.continuity, "loading");
    const resource = f.owner.get(sessions[250]);
    f.owner.preload(sessions[250], scope(), sessions);
    assertEquals(f.owner.get(sessions[250]), resource);
    await f.reply();
    assertEquals(resource?.state.messageIDs.length, 10);
    const background = () =>
      f.requests.filter((r) =>
        (r.params as { sessionID: string }).sessionID !== "s250"
      ).length;
    assert(background() <= 4);
    // The selected reserve never waits for a background read to finish.
    assert(
      f.requests.some((r) =>
        (r.params as { before?: string }).before === "fixture:70"
      ),
    );
    await f.reply(
      f.requests.findIndex((r) =>
        (r.params as { sessionID: string; before?: string }).sessionID ===
          "s250"
      ),
    );
    assertEquals(resource?.state.messageIDs.length, 20);
    assertEquals(f.requests.length, 4);
    assertEquals(background(), 4);
  } finally {
    f.stop();
  }
});

Deno.test("reconnect queues selected, attention, recent scopes, supervision, then idle opened history", async () => {
  const states: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => states });
  const settings = { ...policy, concurrency: 1 };
  const f = fixture(settings, undefined, entities);
  try {
    f.owner.attachServer("server");
    f.owner.setDemand({
      scope: scope("/idle"),
      sessions: [target("idle")],
      selected: target("idle"),
    });
    await f.reply(0, 1);
    f.time.advance(101);
    f.owner.setDemand({
      scope: scope("/recent"),
      sessions: [target("recent")],
      selected: target("selected"),
    });
    while (f.requests.length) await f.reply(0, 1);
    for (
      const [id, state] of [
        ["working", "working"],
        ["blocked", "blocked"],
        ["finished", "finished"],
      ] as const
    ) {
      const key = entityKey("session", id);
      states[key] = presentedEntity("session", id, state);
      entities.observe([key], "live");
    }
    await turns();
    while (f.requests.length) await f.reply(0, 1);
    f.owner.receive("server", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 1,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        attention: [{ sessionID: "attention", kinds: ["permission"] }],
      },
    }, true);
    while (f.requests.length) await f.reply(0, 1);
    f.owner.receive("server", {
      t: "welcome",
      messages: settings,
    } as never, true);
    const order: string[] = [];
    while (f.requests.length) {
      assertEquals(f.requests.length, 1);
      order.push((f.requests[0].params as { sessionID: string }).sessionID);
      await f.reply(0, 1);
    }
    assertEquals(order, [
      "selected",
      "attention",
      "recent",
      "working",
      "blocked",
      "finished",
      "idle",
    ]);
  } finally {
    f.stop();
    entities.stop();
  }
});

Deno.test("new supervision reads precede queued idle opened history", async () => {
  const states: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => states });
  const f = fixture({ ...policy, concurrency: 1 }, undefined, entities);
  try {
    f.owner.attachServer("server");
    f.owner.setDemand({ sessions: [], selected: target("idle") });
    await f.reply(0, 1);
    f.owner.setDemand({ sessions: [], selected: target("selected") });
    const idle = f.owner.get(target("idle"))!.refetch();
    const key = entityKey("session", "working");
    states[key] = presentedEntity("session", "working", "working");
    entities.observe([key], "live");
    await turns();
    const order: string[] = [];
    while (f.requests.length) {
      order.push((f.requests[0].params as { sessionID: string }).sessionID);
      await f.reply(0, 1);
    }
    await idle;
    assertEquals(order, ["selected", "working", "idle"]);
  } finally {
    f.stop();
    entities.stop();
  }
});

Deno.test("never-opened bodies cool on one deadline timer, abort queued work and fence late frames", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    const previousContent = a.state.content;
    const paging = a.older();
    await f.reply();
    await paging;
    assertEquals(
      a.state.content === previousContent,
      false,
      "membership publication must invalidate a framework's borrowed content reference",
    );
    const retained = a.state.messagesByID["a-070"];
    f.owner.setDemand({
      scope: scope("/b"),
      sessions: [target("b")],
      selected: target("b"),
    });
    assertEquals(a.state.temperature, "warm");
    f.time.advance(99);
    assertEquals(a.state.messagesByID["a-070"], retained);
    assertEquals(f.time.timers, 1);
    f.time.advance(1);
    assertEquals(a.state.temperature, "cold");
    assertEquals(a.state.messageIDs, []);
    assertEquals(Object.keys(a.state.messagesByID), []);
    assertEquals(a.state.replyIDs, []);
    assertEquals(Object.keys(a.state.repliesByID), []);
    assertEquals(a.state.content.messages, []);
    assertEquals(a.state.recovering, []);
    assertEquals(a.state.pageLoading, false);
    assertEquals(
      f.connection.requests.operations("a").filter((operation) =>
        !["succeeded", "failed", "released"].includes(operation.state.phase)
      ).length,
      0,
    );
    assertEquals(f.subscriptions.has("a"), false);
    f.owner.stop();
    assertEquals(f.subscriptions.size, 0);
    assertEquals(f.time.timers, 0);
  } finally {
    f.stop();
  }
});

Deno.test("attention edges expire despite repeated metadata, never navigate or mark seen, and rehydrate only once", async () => {
  const f = fixture(policy);
  try {
    f.owner.preload(target("a"), scope(), [target("a"), target("b")]);
    await f.reply();
    await f.reply();
    await f.reply();
    await f.reply();
    assertEquals(f.owner.get(target("a"))?.state.temperature, "warm");
    assertEquals(f.requests.length, 0);
    f.time.advance(30);
    assertEquals(f.owner.get(target("a"))?.state.temperature, "cold");
    assertEquals(f.owner.get(target("a"))?.state.messageIDs, []);
    assertEquals(f.subscriptions.size, 0);
    assertEquals(f.time.timers, 0);
  } finally {
    f.stop();
  }
});

Deno.test("a never-opened preload still trims its live tail and cools", async () => {
  const f = fixture(policy);
  try {
    f.owner.preload(target("a"), scope(), [target("a")]);
    while (f.requests.length) await f.reply();
    const a = f.owner.get(target("a"))!;
    assertEquals(a.state.messageIDs.length, 20);
    for (let i = 80; i < 180; i++) {
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock: { epoch: "fixture", seq: i - 79 },
        event: { op: "message.upsert", message: f.messages("a", 180)[i] },
      }, true);
    }
    assertEquals(
      a.state.messageIDs,
      f.messages("a", 180).slice(-20).map(({ id }) => id),
    );
    f.time.advance(policy.preloadms);
    assertEquals(a.state.temperature, "cold");
    assertEquals(a.state.messageIDs, []);
    assertEquals(f.subscriptions.size, 0);
  } finally {
    f.stop();
  }
});

Deno.test("opened history releases on deletion and server removal", async () => {
  let deleted = false;
  const f = fixture(policy, (id) =>
    deleted && id === "a"
      ? {
        id,
        directory: "/a",
        title: id,
        projectID: "p",
        timeCreated: 1,
        timeUpdated: 2,
        status: "idle",
        archived: false,
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
        digest: { state: "ready", revision: 0, turns: {} },
        deleted: { at: 2, how: "otk" },
      }
      : undefined);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    while (f.requests.length) await f.reply();
    const a = f.owner.get(target("a"))!;
    f.owner.setDemand({
      scope: scope("/b"),
      sessions: [target("b")],
      selected: target("b"),
    });
    while (f.requests.length) await f.reply();
    deleted = true;
    f.owner.receive(
      "server",
      { t: "index.snapshot", rev: 1, entries: [] },
      true,
    );
    assertEquals(a.state.temperature, "cold");
    assertEquals(a.state.messageIDs, []);
    assertEquals(f.subscriptions.has("a"), false);
    const b = f.owner.get(target("b"))!;
    f.owner.removeServer("server");
    assertEquals(b.state.messageIDs, []);
    assertEquals(f.owner.get(target("b")), undefined);
    assertEquals(f.subscriptions.size, 0);
    f.owner.setDemand({ sessions: [] });
    assertEquals(f.subscriptions.size, 0);
  } finally {
    f.stop();
  }
});

Deno.test("native-message viewport reserve refills at twenty and reverse motion reuses retained identities", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    assertEquals(a.state.messageIDs.length, 20);
    a.viewport({ first: "a-070", last: "a-079" });
    await f.reply();
    await f.reply();
    assertEquals(a.state.messageIDs.length, 40);
    a.viewport({ first: "a-065", last: "a-074" });
    assertEquals(f.requests.length, 0);
    a.viewport({ first: "a-040", last: "a-049" });
    assertEquals(f.requests.length, 1);
  } finally {
    f.stop();
  }
});

Deno.test("warm return preserves all opened history and current tail authority", async () => {
  const f = fixture(policy);
  try {
    const demand = {
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    };
    f.owner.setDemand(demand);
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    a.viewport({ first: "a-070", last: "a-079" });
    await f.reply();
    await f.reply();
    assertEquals(a.state.messageIDs.length, 40);
    const tail = a.state.messagesByID["a-070"];
    a.viewport(undefined);
    f.owner.setDemand({ scope: scope("/b"), sessions: [] });
    assertEquals(a.state.messageIDs.length, 40);
    f.owner.setDemand(demand);
    assertEquals(
      f.requests,
      [],
      "An intact warm tail needs no newest-page repair",
    );
    assertEquals(a.state.messagesByID["a-070"], tail);
    assert(a.state.messagesByID["a-070"] === tail);
    const older = a.ensure("a-035");
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { before?: string }).before,
      "fixture:40",
    );
    await f.reply();
    await older;
    assert(a.state.messagesByID["a-070"] === tail);
    assert(a.state.messagesByID["a-035"]);
  } finally {
    f.stop();
  }
});

Deno.test("never-opened warm live tails stay bounded, visited bodies survive until cooling and cold content cannot resurrect", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    a.viewport({ first: "a-070", last: "a-079" });
    f.owner.setDemand({ scope: scope("/b"), sessions: [] });
    const event = (seq: number, event: ContentOp) =>
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        event,
        clock: { epoch: "fixture", seq },
      }, true);
    for (let i = 0; i < 100; i++) {
      event(i + 1, {
        op: "message.upsert",
        message: f.messages("a", 200)[80 + i],
      });
    }
    assert(
      a.state.messageIDs.length <= 60,
      "only visited identities plus the live tail survive",
    );
    assert(a.state.messagesByID["a-070"]);
    assertEquals(
      a.state.messageIDs,
      f.messages("a", 180).slice(160).map((message) => message.id),
      "warm custody does not join visited bodies across an evicted interval",
    );
    f.time.advance(100);
    assertEquals(a.state.messageIDs, []);
    assertEquals(Object.keys(a.state.messagesByID), []);
    event(101, { op: "message.upsert", message: f.messages("a")[0] });
    assertEquals(a.state.messageIDs, []);
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { before?: string }).before,
      undefined,
    );
  } finally {
    f.stop();
  }
});

Deno.test("scope interaction alone refreshes cooling and policy changes re-evaluate deadlines without replacing active work", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
    });
    await f.reply();
    await f.reply();
    const a = f.owner.get(target("a"))!;
    f.owner.setDemand({ scope: scope("/b"), sessions: [] });
    f.time.advance(60);
    f.owner.interact(scope());
    f.time.advance(60);
    assertEquals(a.state.temperature, "warm");
    f.owner.receive(
      "server",
      { t: "welcome", messages: { ...policy, coolms: 50 } } as never,
      true,
    );
    assertEquals(a.state.temperature, "cold");
    assertEquals(f.subscriptions.size, 0);
    f.owner.removeServer("server");
    assertEquals(f.owner.get(target("a")), undefined);
  } finally {
    f.stop();
  }
});

Deno.test("a bounded live tail reacquires its current native cursor before traversing a discarded warm gap", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
    });
    await f.reply();
    await f.reply();
    f.owner.setDemand({ scope: scope("/b"), sessions: [] });
    const messages = f.messages("a", 180);
    for (let i = 80; i < 180; i++) {
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        event: { op: "message.upsert", message: messages[i] },
        clock: { epoch: "fixture", seq: i - 79 },
      }, true);
    }
    const a = f.owner.get(target("a"))!;
    assertEquals(a.state.messageIDs.length, 20);
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    assertEquals(
      a.state.continuity,
      "ready",
      "the current warm tail is already ready while continuation is repaired",
    );
    let settled = false;
    const work = a.older().then(() => {
      settled = true;
    });
    for (let i = 0; i < 4 && !settled; i++) await f.reply(0, 180);
    await work;
    assert(
      a.state.messagesByID["a-159"],
      "scrolling back reaches the immediate predecessor of the current tail",
    );
    assertEquals(
      !!a.state.messagesByID["a-050"],
      false,
      "a retired cursor cannot skip the discarded range",
    );
  } finally {
    f.stop();
  }
});

Deno.test("a warm tail admits a newly observed message within its retained chronological range", async () => {
  const f = fixture(policy);
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
    });
    await f.reply();
    await f.reply();
    f.owner.setDemand({ scope: scope("/b"), sessions: [] });
    const message = {
      ...f.messages("a")[75],
      id: "a-075-late",
      time: { created: 75.5 },
    };
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      event: { op: "message.upsert", message },
      clock: { epoch: "fixture", seq: 1 },
    }, true);
    assert(
      f.owner.get(target("a"))?.state.messagesByID[message.id],
      "late observation within the ready tail is still current content",
    );
    assertEquals(f.owner.get(target("a"))?.state.messageIDs.length, 20);
    assertEquals(
      f.owner.get(target("a"))?.latestPrompt()?.id,
      "a-079",
      "historical user headers cannot replace newer composer context",
    );
  } finally {
    f.stop();
  }
});

for (const warm of [false, true]) {
  Deno.test(`native source order admits a new identity with a copied old timestamp: warm=${warm}`, async () => {
    const f = fixture(policy);
    try {
      f.owner.setDemand({
        scope: scope(),
        sessions: [target("a")],
        selected: target("a"),
      });
      const messages = f.messages("a").map((message, sourceOrder) => ({
        ...message,
        sourceOrder,
      }));
      for (let i = 0; i < 2; i++) {
        const request = f.requests.shift()!;
        replyRequest(
          f.connection.rpc,
          request,
          fixturePage(
            "a",
            messages,
            (request.params as { before?: string }).before,
          ),
        );
        await turns();
      }
      if (warm) f.owner.setDemand({ scope: scope("/b"), sessions: [] });
      const message = { ...messages[0], id: "native-new", sourceOrder: 80 };
      f.owner.receive("server", {
        t: "content",
        sessionID: "a",
        clock: { epoch: "fixture", seq: 1 },
        event: { op: "message.upsert", message },
      }, true);
      assertEquals(
        f.owner.get(target("a"))?.state.messageIDs.at(-1),
        "native-new",
      );
    } finally {
      f.stop();
    }
  });
}

Deno.test("2.345: a stale prompt repair after session.selection never replaces the live selection", async () => {
  const f = fixture(policy);
  const opus = { provider: "history-provider", model: "historical" };
  const neon = { provider: "live-provider", model: "live" };
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    await f.reply();
    await f.reply();
    const transcript = f.owner.get(target("a"))!;
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      event: { op: "session.selection", selection: { model: neon } },
      clock: { epoch: "fixture", seq: 1 },
    }, true);
    // The newest prompt is repaired with an annotation from a switch row
    // that predates the live selection.
    const latest = f.messages("a").at(-1)!;
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      event: {
        op: "message.upsert",
        message: { ...latest, model: opus } as typeof latest,
      },
      clock: { epoch: "fixture", seq: 2 },
    }, true);
    assertEquals(transcript.state.latestPrompt?.model, opus);
    assertEquals(transcript.state.info?.selection?.model, neon);
    assertEquals(
      resolveSessionSelectionContext(
        transcript.state.latestPrompt,
        transcript.state.info?.selection,
      )?.model,
      neon,
    );
  } finally {
    f.stop();
  }
});

Deno.test("2.389: reconciling a newer newest page drops stale inbox messages and keeps still-queued ones", async () => {
  const f = fixture(policy);
  const queued = (id: string, created: number): Message => ({
    id,
    sessionID: "a",
    role: "user",
    time: { created },
    inbox: { delivery: "queue" },
    parts: [],
  });
  const historyMsg = (id: string, created: number): Message => ({
    id,
    sessionID: "a",
    role: "user",
    time: { created },
    parts: [],
  });
  try {
    f.owner.setDemand({
      scope: scope(),
      sessions: [target("a")],
      selected: target("a"),
    });
    const transcript = f.owner.get(target("a"))!;
    // Yesterday's newest page had committed history plus a queued inbox prompt (9:32 PM).
    const yesterday = [
      historyMsg("m01", 100),
      historyMsg("m02", 200),
      queued("msg_yesterday_queue", 300),
    ];
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("a", yesterday),
    );
    await turns();
    assertEquals(transcript.state.messageIDs.at(-1), "msg_yesterday_queue");
    assertEquals([...transcript.state.queuedIDs], ["msg_yesterday_queue"]);
    assertEquals(transcript.state.headRevision, 1);

    // Later today (10:54 AM): yesterday's prompt already promoted and scrolled above the
    // newest 10 messages; the newest page has 10 newer normal messages and zero inbox entries.
    const today = Array.from(
      { length: 10 },
      (_, i) => historyMsg(`today_${i}`, 10_000 + i),
    );
    const refresh = transcript.refetch();
    const request = f.requests.shift()!;
    replyRequest(
      f.connection.rpc,
      request,
      {
        ...fixturePage("a", [
          historyMsg("m01", 100),
          historyMsg("m02", 200),
          historyMsg("msg_yesterday_queue", 500),
          ...today,
        ]),
        items: today,
        older: "before-today",
        from: { epoch: "fixture-2", seq: 1 },
        clock: { epoch: "fixture-2", seq: 1 },
      },
    );
    await refresh;
    await turns();
    assertEquals(transcript.state.headRevision, 2);
    assertEquals(
      transcript.state.messagesByID["msg_yesterday_queue"],
      undefined,
    );
    assertEquals(
      transcript.state.messageIDs.includes("msg_yesterday_queue"),
      false,
    );
    assertEquals(
      transcript.state.content.messages.some(({ id }) =>
        id === "msg_yesterday_queue"
      ),
      false,
    );
    assertEquals([...transcript.state.queuedIDs], []);
    assertEquals(transcript.state.messageIDs.at(-1), "today_9");

    // A still-queued inbox message present in a fresh newest page stays pinned at the bottom.
    const stillWaiting = queued("msg_still_queued", 20_000);
    f.requests.length = 0;
    const refresh2 = transcript.refetch();
    const request2 = f.requests.shift()!;
    assertEquals((request2.params as { before?: string }).before, undefined);
    replyRequest(
      f.connection.rpc,
      request2,
      {
        ...fixturePage("a", [...today, stillWaiting]),
        items: [...today, stillWaiting],
        older: "before-today",
        from: { epoch: "fixture-3", seq: 1 },
        clock: { epoch: "fixture-3", seq: 1 },
      },
    );
    await refresh2;
    await turns();
    assertEquals(transcript.state.headRevision, 3);
    assertEquals(transcript.state.messageIDs.at(-1), "msg_still_queued");
    assertEquals([...transcript.state.queuedIDs], ["msg_still_queued"]);
  } finally {
    f.stop();
  }
});
