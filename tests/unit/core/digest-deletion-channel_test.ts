// SPDX-License-Identifier: LGPL-3.0-only
import { cfg } from "../../support/config.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import { sessionFactToMetadata } from "../../../core/reports/bridge.ts";
import type { SessionID } from "@otk/contract";
import { digestWorkerFault } from "../../support/digest-worker-fault.ts";
import { resources, tempDir, test } from "../../support/resources.ts";
import { waitFor } from "../../support/opencode.ts";

Deno.test("hosted removal retains the same intent across a native report or a failed effect", async function hostedDeletionIntent() {
  const bridge = new DigestBridge({
    statePath: "/unused",
    provider: "test",
    policy: cfg().digest,
    publish() {},
  });
  const phases: unknown[][] = [];
  const id = "tstv1-owned";
  let intent: string | undefined;
  bridge.deleteIntent = async (session, observedIntent, phase, connection) => {
    await Promise.resolve();
    if (phase === "begin") intent = observedIntent;
    assertEquals(observedIntent, intent);
    phases.push([session, phase, connection]);
  };
  bridge.deleted = (connection, session) => {
    phases.push([session, "observed", connection]);
    return Promise.resolve();
  };
  await bridge.withRemovalIntent(id, function remove() {
    bridge.observeRemoval(id);
    return Promise.resolve();
  });
  assertEquals(phases, [[id, "begin", 0], [id, "observed", 0], [
    id,
    "confirmed",
    0,
  ]]);
  phases.length = 0;
  await assertRejects(
    () =>
      bridge.withRemovalIntent(id, function remove() {
        return Promise.reject(new Error("Native removal failed"));
      }),
    Error,
    "Native removal failed",
  );
  assertEquals(phases, [[id, "begin", 0], [id, "failed", 0]]);
});

Deno.test("accepted native metadata only schedules derived work after a changed current observation", function reportDigestMetadata() {
  const owner = new DigestBridge({
    statePath: "/unused",
    provider: "test",
    policy: cfg().digest,
    publish() {},
  });
  const id = "tstv1-observed" as SessionID;
  const row = sessionFactToMetadata({
    id,
    title: "Initial",
    workspace: { kind: "directory", path: "/work" },
    activityAuthority: "current",
  });
  const observed: unknown[] = [];
  owner.observe = (_connection, dirty) => observed.push(...dirty);
  owner.observeMetadata(row);
  owner.observeMetadata({ ...row }, row);
  owner.observeMetadata(
    { ...row, activityAuthority: "stale", title: "Old" },
    row,
  );
  owner.observeMetadata({ ...row, title: "Renamed" }, row);
  assertEquals(observed, [
    { sessionID: id, revision: 1, reason: "metadata" },
    { sessionID: id, revision: 2, reason: "metadata" },
  ]);
});

Deno.test("native population preserves the instance's explicit discovery exclusion", function testProjectDiscoveryPolicy() {
  const owner = new DigestBridge({
    statePath: "/unused",
    provider: "test",
    policy: cfg().digest,
    publish() {},
  });
  owner.discoveryProject("/excluded", false);
  const activated: string[] = [];
  owner.discoveryProject = function discover(directory, active) {
    if (active) activated.push(directory);
  };
  owner.observeProjectPopulation("/excluded");
  owner.observeProjectPopulation("/new");
  assertEquals(activated, ["/new"]);
});

Deno.test("native transcript reports schedule exact changed keys and invalidate unknown ranges", function reportTranscriptChanges() {
  const owner = new DigestBridge({
    statePath: "/unused",
    provider: "test",
    managedReader: true,
    policy: cfg().digest,
    publish() {},
  });
  const session = "tstv1-affected" as SessionID;
  const base = { stream: "test", session };
  const observed: unknown[] = [];
  owner.observe = (connection, dirty) => observed.push([connection, dirty]);
  owner.observeTranscript({
    ...base,
    snapshot: { messages: [] },
  });
  owner.observeTranscript({
    ...base,
    changed: ["m", "m"],
    endedReplies: ["end"],
  });
  owner.observeTranscript({ ...base, invalid: { kind: "compaction" } });
  assertEquals(observed, [
    [0, [
      {
        sessionID: session,
        revision: 1,
        reason: "messages",
        messages: ["m", "end"],
      },
      { sessionID: session, revision: 1, reason: "helper", messages: ["m"] },
    ]],
    [0, [{
      sessionID: session,
      revision: 2,
      reason: "messages",
      messages: undefined,
    }]],
  ]);
});

test("accepted deletions survive a worker restart, coalesce in bounded batches and keep current OTK intent authority without provider health", async () => {
  const root = await tempDir("deletion-channel-");
  let online = true;
  let inventory = [0, 1, 2];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/global/health") return Response.json({ healthy: online });
      if (path === "/experimental/session") {
        return Response.json(
          inventory.map((n) => ({
            id: `ses_${n}`,
            directory: "/p",
            projectID: "p",
            title: `Session ${n}`,
            time: { created: 1, updated: 2 },
          })),
        );
      }
      return Response.json([]);
    },
  );
  resources().defer("deletion HTTP", () => server.shutdown());
  const active = new Set<number>();
  let maximum = 0, sent = 0, rows = 0, crashes = 0;
  const failWorker = digestWorkerFault({
    received(message) {
      if (message.t === "accepted") active.delete(message.id);
    },
    sent(command) {
      if (command.t === "deleted") {
        sent++;
        active.add(command.id);
        maximum = Math.max(maximum, active.size);
        const sessions = Reflect.get(command, "sessions");
        rows += Array.isArray(sessions) ? sessions.length : 1;
        assertEquals(!Array.isArray(sessions) || sessions.length <= 2, true);
      }
    },
  });
  const deleted = new Map<string, string>();
  const ready = new Set<string>();
  const options = {
    statePath: root,
    provider: "opencode-v1",
    native: {
      harness: {
        url: `http://127.0.0.1:${server.addr.port}`,
        db: root + "/absent.db",
        username: "",
        password: "",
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
      maxpending: 2,
      idlems: 1,
      parallel: 3,
      background: false,
      publishrows: 2,
      retryms: 1000,
      busyms: 100,
    },
    publish: (value: import("@otk/harness").DigestPublication) => {
      if (value.delta.summary.state === "ready") ready.add(value.sessionID);
      if (value.delta.deleted) {
        deleted.set(value.sessionID, value.delta.deleted.how);
      }
    },
    diagnostic: () => {},
  };
  const bridge = new DigestBridge({
    ...options,
    unready: () => {
      crashes++;
    },
  });
  try {
    bridge.scope("viewer", { sessions: [] });
    await bridge.catalog(1, new AbortController().signal);
    await waitFor(() => ready.size, (n) => n === 3);
    await bridge.deleteIntent("opcv1-ses_0", "owned", "begin", 1);
    failWorker();
    await waitFor(() => crashes, (n) => n === 1);
    online = false;
    await Promise.all(
      Array.from(
        { length: 1000 },
        (_, n) => bridge.deleted(1, `opcv1-ses_${n % 3}`, 9),
      ),
    );
    assertEquals([...deleted].sort(), [["opcv1-ses_0", "otk"], [
      "opcv1-ses_1",
      "provider",
    ], ["opcv1-ses_2", "provider"]]);
    assertEquals(maximum, 1);
    assertEquals(rows, 3);
    assertEquals(sent, 2);
    await bridge.stop();
    deleted.clear();
    const restarted = new DigestBridge(options);
    try {
      restarted.scope("viewer", { sessions: [] });
      await restarted.start();
      // Q1 replaces population replay with explicit retained-key acquisition, even offline.
      await restarted.hydrate(
        ["opcv1-ses_0", "opcv1-ses_1", "opcv1-ses_2"],
        new AbortController().signal,
        true,
      );
      await waitFor(() => deleted.size, (n) => n === 3);
      assertEquals(deleted.size, 3);

      online = true;
      inventory = [];
      await restarted.catalog(2, new AbortController().signal);
      const progress = await waitFor(
        () =>
          restarted.progress().find((value) => value.directory === undefined),
        (value) =>
          value !== undefined && value.generation.includes(":2:") &&
          value.eligible !== null,
      );
      assertEquals(
        [progress!.phase, progress!.eligible, progress!.queued],
        ["ready", 0, 0],
      );
    } finally {
      await restarted.stop();
    }
  } finally {
    await bridge.stop();
  }
});
