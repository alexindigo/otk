// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { SessionIndex } from "@otk/harness";
import { createIndex, sessionSummary, summaryMeter } from "@otk/client";
import {
  decodeDerived,
  knownDerived,
  type SessionMetadata,
} from "@otk/protocol";
import { DigestDb, digestMigrations, DigestStore } from "@otk/store";
import { opencodeV1DigestMigrations } from "@otk/harness-opencode-v1";
import {
  helper,
  snapshot,
  usage as storedUsage,
  write,
} from "../../../core/digest/storage.ts";
import {
  acceptDigestSequence,
  hydrateLeaseKey,
} from "../../../core/digest/bridge.ts";
import type { FromWorker, ToWorker } from "../../../core/digest/protocol.ts";
import { cfg } from "../../support/config.ts";
import { tempDir, test } from "../../support/resources.ts";
import { waitFor } from "../../support/opencode.ts";

const metadata: SessionMetadata = {
  id: "opcv1-ses_retained",
  directory: "/p",
  projectID: "p",
  title: "Retained",
  timeCreated: 1,
  timeUpdated: 2,
  archived: false,
  status: "idle",
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
};
const tokens = {
  input: 20,
  output: 3,
  reasoning: 2,
  cache: { read: 4, write: 1 },
};
const usage = knownDerived(
  {
    calls: 1,
    cost: 0,
    tokens,
    contextPeak: 25,
    timing: {
      state: "unknown" as const,
      start: 1000,
      terminal: true,
      reason: "migration" as const,
    },
  },
  "native/call",
  7,
  true,
);
const context = knownDerived(
  { callID: "call", model: { provider: "p", model: "m" }, context: tokens },
  "native/call",
  7,
  true,
);

test("pre-contract cache migration retains knowledge without inventing finality or call identity", async () => {
  const root = await tempDir("digest-result-upgrade-");
  const old = new DigestDb(root, [{
    ...digestMigrations,
    migrations: digestMigrations.migrations.slice(0, 2),
  }], { busyms: 100 });
  old.connection.exec(`
    INSERT INTO digest_sessions(id,provider,directory,project_id,title,time_created,time_updated,archived,state,revision,call_count,cost,last_agent,context_input)
    VALUES('opcv1-ses_retained','opencode-v1','/p','p','Retained',1,2,0,'digesting',7,1,0,'build',20);
    INSERT INTO digest_sessions(id,provider,directory,project_id,title,time_created,time_updated,archived,state)
    VALUES('opcv1-ses_empty','opencode-v1','/p','p','Empty',1,2,0,'digesting');
    INSERT INTO digest_turns(session_id,turn_id,call_count,cost,revision) VALUES('opcv1-ses_retained','turn',1,0,7);
    INSERT INTO digest_helpers(session_id,state,revision,tool_count) VALUES('opcv1-ses_retained','digesting',7,2);
  `);
  await old.close();
  const db = new DigestDb(root, [digestMigrations], { busyms: 100 });
  try {
    const store = new DigestStore(db);
    const saved = snapshot(store.summary([metadata.id])[0]);
    assert(saved.summary.total?.state === "known");
    assertEquals(saved.summary.total.value.cost, 0);
    assertEquals(saved.summary.total.final, false);
    assert(saved.summary.last?.state === "known");
    assertEquals(saved.summary.last.value.callID, null);
    assertEquals(saved.summary.last.value.context?.input, 20);
    assertEquals(storedUsage(store.turn(metadata.id, "turn")!).state, "known");
    assertEquals(
      helper(store.helpers([metadata.id])[0]).progress.state,
      "known",
    );
    assertEquals(
      snapshot(store.summary(["opcv1-ses_empty"])[0]).summary.total,
      { state: "pending" },
    );
  } finally {
    await db.close();
  }
});

test("derived codecs retain witnesses, finality, null reporting and explicit no-value states", () => {
  for (
    const result of [usage, { state: "pending" }, { state: "unavailable" }]
  ) {
    assertEquals(
      decodeDerived(JSON.parse(JSON.stringify(result)), (value) => value),
      result,
    );
  }
  const unknown = knownDerived(
    { ...usage.state === "known" ? usage.value : {}, cost: null },
    "native/call",
    8,
  );
  assertEquals(
    decodeDerived(JSON.parse(JSON.stringify(unknown)), (value) => value),
    unknown,
  );
  for (
    const invalid of [
      { state: "pending", value: 0 },
      {
        state: "known",
        value: 0,
        final: true,
        witness: { source: "", revision: 0 },
      },
      {
        state: "known",
        value: 0,
        final: true,
        witness: { source: "native", revision: -1 },
      },
    ]
  ) assertThrows(() => decodeDerived(invalid, (value) => value), TypeError);
});

test("digest recovery has the same absent-error shape in memory and on wire", () => {
  const server = new SessionIndex(), client = createIndex();
  server.upsertMetadata(metadata);
  client.receive("one", {
    t: "index.snapshot",
    rev: 1,
    entries: server.snapshotEntries().map((entry) => structuredClone(entry)),
  });
  let revision = 1;
  for (const error of ["Source failure", undefined]) {
    const delta = {
      id: metadata.id,
      revision: ++revision,
      summary: {
        state: "ready" as const,
        revision,
        total: usage,
        ...(error === undefined ? {} : { error }),
      },
      turns: { upsert: {}, remove: [] },
      deleted: null,
    };
    server.applyDigest(delta);
    client.receive(
      "one",
      JSON.parse(JSON.stringify({
        t: "index.patch",
        rev: revision,
        ops: [{ op: "digest", ...delta }],
      })),
    );
    for (
      const entry of [server.get(metadata.id), client.get("one", metadata.id)]
    ) {
      assertEquals(Object.hasOwn(entry!.digest, "error"), error !== undefined);
      assertEquals(entry!.digest.error, error);
      assertEquals(entry!.digest, JSON.parse(JSON.stringify(entry!.digest)));
      assertEquals(entry!.digest.total, usage);
    }
    assertEquals(
      client.get("one", metadata.id)!.digest,
      server.get(metadata.id)!.digest,
    );
  }
});

const replayProvider = "opencode-v1";
const replayMigrations = [digestMigrations, opencodeV1DigestMigrations];

test("multipart cached replay under held credit and worker restart preserve each known unit", async () => {
  const root = await tempDir("digest-result-replay-");
  const db = new DigestDb(
    root,
    replayMigrations,
    { busyms: 100 },
  );
  const store = new DigestStore(db);
  write(store, replayProvider, metadata, {
    summary: { state: "ready", revision: 9, total: usage, last: context },
    helper: {
      state: "ready",
      revision: 4,
      progress: knownDerived(
        { toolCount: 2, current: { name: "read" }, time: { start: 1, end: 2 } },
        "native/helper",
        4,
        true,
      ),
    },
    turns: {
      upsert: {
        a: usage,
        b: usage,
        c: usage,
        retired: usage,
        pending: { state: "pending" },
      },
      remove: [],
    },
    deleted: null,
  });
  write(store, "opencode-v1", metadata, {
    summary: { state: "ready", revision: 10, total: usage, last: context },
    turns: { upsert: {}, remove: ["retired"] },
    deleted: null,
  });
  await db.close();
  const server = new SessionIndex(), client = createIndex();
  server.upsertMetadata(metadata);
  assertEquals(sessionSummary(server.get(metadata.id)), undefined);
  assertEquals(summaryMeter(server.get(metadata.id)).phase, "unknown");
  assertEquals(summaryMeter(server.get(metadata.id)).tokens, undefined);
  let revision = 0;
  for (const restart of [false, true]) {
    const worker = new Worker(
      new URL("../../../core/digest/worker.ts", import.meta.url).href,
      { type: "module" },
    );
    const frames: FromWorker[] = [], run = crypto.randomUUID();
    const send = (message: ToWorker) => worker.postMessage(message);
    const receive = (data: FromWorker) => {
      frames.push(data);
      if (data.t === "catalog") {
        for (const entry of data.entries) server.upsertMetadata(entry);
        client.receive("one", {
          t: "index.snapshot",
          rev: ++revision,
          entries: server.snapshotEntries().map((entry) =>
            structuredClone(entry)
          ),
        });
      }
      if (data.t === "digest") {
        server.applyDigest({
          id: data.sessionID,
          revision: data.revision,
          ...data.delta,
        });
        client.receive("one", {
          t: "index.patch",
          rev: ++revision,
          ops: [{
            op: "digest",
            id: data.sessionID,
            revision: data.revision,
            ...data.delta,
          }],
        });
      }
    };
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (data.t === "digests") {
        for (const value of data.values) {
          receive({ ...value, t: "digest", run: data.run, id: 0 });
        }
      } else receive(data);
    };
    try {
      send({
        t: "start",
        run,
        id: 1,
        provider: "opencode-v1",
        statePath: root,
        since: 0,
        native: {
          harness: {
            url: "http://127.0.0.1:1",
            username: "",
            password: "",
            db: root + "/absent.db",
            heartbeattimeout: 25,
            reconnectmax: 30,
            requestms: 60000,
          },
          index: { days: 30 },
          attachments: cfg().attachments,
        },
        policy: {
          batch: 2,
          slicems: 8,
          cpu: 1,
          memoryreserve: 1,
          maxpending: 128,
          idlems: 1,
          parallel: 3,
          background: false,
          publishrows: 1,
          retryms: 10,
          busyms: 100,
        },
      });
      await waitFor(
        () => frames.some((frame) => frame.t === "accepted"),
        Boolean,
      );
      send({ t: "credit", run, id: 2, publications: 2 });
      send({
        t: "hydrate",
        run,
        id: 3,
        sessions: [metadata.id],
        retained: true,
      });
      await waitFor(
        () => frames.some((frame) => frame.t === "digest"),
        Boolean,
      );
      const first = frames.find((frame) => frame.t === "digest");
      assert(first?.t === "digest");
      assertEquals(first.last, false);
      assertEquals(
        first.delta.summary.state,
        "ready",
        "Transport completion is not value validity",
      );
      assertEquals(first.delta.summary.total, usage);
      assertEquals(first.delta.summary.last, context);
      for (
        const entry of [server.get(metadata.id), client.get("one", metadata.id)]
      ) {
        assertEquals(sessionSummary(entry)?.cost, 0);
        assertEquals(summaryMeter(entry).tokens, 30);
        assertEquals(entry?.digest.helper?.progress.state, "known");
      }
      // Credit waits yield the executing slot and native permission stays free.
      send({ t: "native.acquire", run, id: 4, lane: "interactive" });
      await waitFor(
        () =>
          frames.some((frame) =>
            frame.t === "native.granted" && frame.id === 4
          ),
        Boolean,
      );
      send({ t: "native.release", run, id: 5, request: 4 });
      if (restart) {
        send({ t: "credit", run, id: 6, publications: 20 });
        await waitFor(
          () => frames.some((frame) => frame.t === "digest" && frame.last),
          Boolean,
        );
        const entry = server.get(metadata.id)!;
        assertEquals(entry.digest.turns.a, usage);
        assertEquals(entry.digest.turns.pending, { state: "pending" });
        assertEquals(entry.digest.turns.retired, undefined);
        assertEquals(
          client.get("one", metadata.id)?.digest.turns,
          entry.digest.turns,
        );
      }
    } finally {
      send({ t: "stop", run, id: 7 });
      await waitFor(
        () => frames.some((frame) => frame.t === "stopped"),
        Boolean,
      );
      worker.terminate();
    }
  }
});

test("hydrateLeaseKey separates metadata and turn-residency leases deterministically", () => {
  const metadataKey = hydrateLeaseKey("metadata", true, ["b", "a", "a"], false);
  const metadataDefault = hydrateLeaseKey("metadata", true, ["a", "b"], true);
  const turnsKey = hydrateLeaseKey("turns", true, ["a", "b"], true);
  assertEquals(
    metadataKey,
    hydrateLeaseKey("metadata", true, ["a", "b"], false),
  );
  assert(metadataKey !== metadataDefault);
  assert(metadataDefault !== turnsKey);
  assert(metadataKey !== turnsKey);
});

test("acceptDigestSequence accepts multi-part snapshots, interrupted restarts and rejects out-of-order or cross-mode parts", () => {
  // Multi-part snapshot (parts 0, 1, 2) at revision 5.
  const p0 = acceptDigestSequence(undefined, {
    revision: 5,
    part: 0,
    last: false,
    snapshot: true,
  });
  assertEquals(p0, { revision: 5, part: 0, last: false, snapshot: true });
  const p1 = acceptDigestSequence(p0, {
    revision: 5,
    part: 1,
    last: false,
    snapshot: true,
  });
  assertEquals(p1, { revision: 5, part: 1, last: false, snapshot: true });
  const p2 = acceptDigestSequence(p1, {
    revision: 5,
    part: 2,
    last: true,
    snapshot: true,
  });
  assertEquals(p2, { revision: 5, part: 2, last: true, snapshot: true });

  // Same-revision snapshot restart at part 0 after interrupted non-last stream.
  const restarted = acceptDigestSequence(
    { revision: 5, part: 1, last: false, snapshot: false },
    { revision: 5, part: 0, last: false, snapshot: true },
  );
  assertEquals(restarted, {
    revision: 5,
    part: 0,
    last: false,
    snapshot: true,
  });

  // Same-revision replay after previous.last === true starts cleanly at part 0.
  assertEquals(
    acceptDigestSequence(p2, {
      revision: 5,
      part: 0,
      last: true,
      snapshot: false,
    }),
    { revision: 5, part: 0, last: true, snapshot: false },
  );

  // Out-of-order part, stale revision, non-snapshot restart while !last, and cross-mode splicing are rejected.
  assertEquals(
    acceptDigestSequence(p0, {
      revision: 5,
      part: 2,
      last: true,
      snapshot: true,
    }),
    undefined,
  );
  assertEquals(
    acceptDigestSequence(p2, {
      revision: 4,
      part: 0,
      last: true,
      snapshot: true,
    }),
    undefined,
  );
  assertEquals(
    acceptDigestSequence(
      { revision: 5, part: 0, last: false, snapshot: false },
      { revision: 5, part: 0, last: true, snapshot: false },
    ),
    undefined,
  );
  assertEquals(
    acceptDigestSequence(p0, {
      revision: 5,
      part: 1,
      last: true,
      snapshot: false,
    }),
    undefined,
  );
});

test("worker hydrate settles DigestBatch before accepted and honors turns: false vs turns: true", async () => {
  const root = await tempDir("digest-hydrate-settle-");
  const db = new DigestDb(
    root,
    replayMigrations,
    { busyms: 100 },
  );
  const store = new DigestStore(db);
  write(store, replayProvider, metadata, {
    summary: { state: "ready", revision: 9, total: usage, last: context },
    turns: { upsert: { t1: usage, t2: usage }, remove: [] },
    deleted: null,
  });
  await db.close();

  const worker = new Worker(
    new URL("../../../core/digest/worker.ts", import.meta.url).href,
    { type: "module" },
  );
  const frames: FromWorker[] = [];
  const run = crypto.randomUUID();
  const send = (message: ToWorker) => worker.postMessage(message);
  worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
    if (data.t === "digests") {
      for (const value of data.values) {
        frames.push({ ...value, t: "digest", run: data.run, id: 0 });
      }
    } else {
      frames.push(data);
    }
  };
  try {
    send({
      t: "start",
      run,
      id: 1,
      provider: replayProvider,
      statePath: root,
      since: 0,
      native: {
        harness: {
          url: "http://127.0.0.1:1",
          username: "",
          password: "",
          db: root + "/absent.db",
          heartbeattimeout: 25,
          reconnectmax: 30,
          requestms: 100,
        },
        index: { days: 30 },
        attachments: cfg().attachments,
      },
      policy: {
        batch: 2,
        slicems: 8,
        cpu: 1,
        memoryreserve: 1,
        maxpending: 128,
        idlems: 1,
        parallel: 3,
        background: false,
        // Larger than 1 session so DigestBatch would hold a partial batch without settle().
        publishrows: 10,
        retryms: 10,
        busyms: 100,
      },
    });
    await waitFor(
      () => frames.some((frame) => frame.t === "accepted" && frame.id === 1),
      Boolean,
    );
    send({ t: "credit", run, id: 2, publications: 20 });

    // 1. Metadata-only hydrate (turns: false): settles before accepted, omits turns and snapshot.
    const metaStart = frames.length;
    send({
      t: "hydrate",
      run,
      id: 3,
      sessions: [metadata.id],
      retained: true,
      turns: false,
    });
    await waitFor(
      () => frames.some((frame) => frame.t === "accepted" && frame.id === 3),
      Boolean,
    );
    const metaSlice = frames.slice(metaStart);
    const metaDigestIdx = metaSlice.findIndex((f) => f.t === "digest");
    const metaAcceptedIdx = metaSlice.findIndex((f) =>
      f.t === "accepted" && f.id === 3
    );
    assert(
      metaDigestIdx >= 0 && metaDigestIdx < metaAcceptedIdx,
      "Metadata digest must flush before hydrate accepted",
    );
    const metaDigest = metaSlice[metaDigestIdx];
    assert(metaDigest.t === "digest");
    assertEquals(metaDigest.snapshot, undefined);
    assertEquals(metaDigest.delta.turns, { upsert: {}, remove: [] });

    // 2. Turn-residency hydrate (turns: true): settles before accepted and marks snapshot: true.
    const turnsStart = frames.length;
    send({
      t: "hydrate",
      run,
      id: 4,
      sessions: [metadata.id],
      retained: true,
      turns: true,
    });
    await waitFor(
      () => frames.some((frame) => frame.t === "accepted" && frame.id === 4),
      Boolean,
    );
    const turnsSlice = frames.slice(turnsStart);
    const turnsDigestIdx = turnsSlice.findIndex((f) => f.t === "digest");
    const turnsAcceptedIdx = turnsSlice.findIndex((f) =>
      f.t === "accepted" && f.id === 4
    );
    assert(
      turnsDigestIdx >= 0 && turnsDigestIdx < turnsAcceptedIdx,
      "Turn snapshot digest must flush before hydrate accepted",
    );
    const turnsDigest = turnsSlice[turnsDigestIdx];
    assert(turnsDigest.t === "digest");
    assertEquals(turnsDigest.snapshot, true);
    assertEquals(Object.keys(turnsDigest.delta.turns.upsert).sort(), [
      "t1",
      "t2",
    ]);

    // 3. Unretained hydrate with unavailable native falls back cleanly and settles before accepted.
    const fallbackStart = frames.length;
    send({
      t: "hydrate",
      run,
      id: 5,
      sessions: [metadata.id],
      retained: false,
      turns: false,
    });
    await waitFor(
      () => frames.some((frame) => frame.t === "accepted" && frame.id === 5),
      Boolean,
    );
    const fallbackSlice = frames.slice(fallbackStart);
    const fallbackDigestIdx = fallbackSlice.findIndex((f) => f.t === "digest");
    const fallbackAcceptedIdx = fallbackSlice.findIndex((f) =>
      f.t === "accepted" && f.id === 5
    );
    assert(
      fallbackDigestIdx >= 0 && fallbackDigestIdx < fallbackAcceptedIdx,
      "Fallback hydrate digest must flush before accepted",
    );
  } finally {
    send({ t: "stop", run, id: 6 });
    await waitFor(
      () => frames.some((frame) => frame.t === "stopped"),
      Boolean,
    );
    worker.terminate();
  }
});
