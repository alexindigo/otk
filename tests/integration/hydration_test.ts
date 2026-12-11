// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  HydrationScope,
  RpcResult,
  ServerFrame,
  TaskRecord,
} from "@otk/protocol";
import { nativeBehavior, nativePrompt } from "../support/native-testing.ts";
import { waitFor } from "../support/opencode.ts";
import { test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

class HydrationPeer extends WsClient {
  holdIndex?: (frame: ServerFrame | undefined) => boolean;
  constructor(base: string, readonly watermark?: number) {
    super(base);
  }
  override send(value: unknown): void {
    const frame = value as { t: string; view?: object };
    if (frame.t === "index.applied" && this.holdIndex?.(this.frames.at(-1))) {
      return;
    }
    if (frame.t === "hello") {
      super.send({
        ...frame,
        hydration: 1,
        view: { ...frame.view, attentionWatermark: this.watermark },
      });
    } else super.send(value);
  }
}

test("M: mixed native peers get scoped attention or the legacy Inbox baseline; live cuts survive a restart", async () => {
  const { oc, sidecar } = await nativeBehavior();
  const session = await oc.createSession("Selected before scoped hydration");
  const app = await sidecar();
  const legacy = new WsClient(app.url);
  await legacy.connect(oc.directory, session.id);
  const welcome = await legacy.wait((frame) => frame.t === "welcome");
  assert(welcome.t === "welcome");
  assertEquals(welcome.hydration, undefined);
  const legacyBaseline = await legacy.wait((frame) =>
    frame.t === "inbox.snapshot"
  );
  assert(legacyBaseline.t === "inbox.snapshot");
  const legacyReady = await legacy.wait((frame) => frame.t === "view.ready");
  const legacyConnect = legacy.frames.slice(
    0,
    legacy.frames.indexOf(legacyReady),
  );
  assert(legacyConnect.some((frame) => frame.t === "programs"));
  assert(legacyConnect.some((frame) => frame.t === "projects.order"));
  await legacy.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );

  const watermark = Date.now();
  await nativePrompt(oc, session.id, "Finish after the hydration mark");
  const finish = await legacy.wait((frame) =>
    frame.t === "inbox.patch" &&
    frame.ops.some((op) =>
      op.op === "finish" && op.sessionID === session.id && op.time > watermark
    )
  );
  assert(finish.t === "inbox.patch");
  const scoped = new HydrationPeer(app.url, watermark);
  await scoped.connect(oc.directory, session.id);
  const negotiated = await scoped.wait((frame) => frame.t === "welcome");
  assert(negotiated.t === "welcome");
  assertEquals(negotiated.hydration, 1);
  const attention = await scoped.wait((frame) =>
    frame.t === "hydration.attention"
  );
  assert(attention.t === "hydration.attention");
  assertEquals(attention.epoch, 1);
  assertEquals(attention.sessions, [{
    sessionID: session.id,
    kinds: ["finished"],
  }]);
  const scopedReady = await scoped.wait((frame) =>
    frame.t === "view.ready" && frame.epoch === 1
  );
  const scopedConnect = scoped.frames.slice(
    0,
    scoped.frames.indexOf(scopedReady),
  );
  assertEquals(
    scopedConnect.filter((frame) =>
      frame.t === "programs" || frame.t === "projects.order"
    ),
    [],
  );
  const firstUse = new HydrationPeer(app.url);
  await firstUse.connect();
  const firstAttention = await firstUse.wait((frame) =>
    frame.t === "hydration.attention"
  );
  assert(firstAttention.t === "hydration.attention");
  assertEquals(firstAttention.sessions, []);
  await firstUse.close();

  scoped.send({
    t: "view",
    epoch: 2,
    crumbs: [],
    rows: [],
    attentionWatermark: -1,
  });
  await scoped.wait((frame) => frame.t === "error" && frame.code === "frame");
  scoped.lease({
    directory: oc.directory,
    selected: session.id,
    crumbs: [],
    rows: [],
    attentionWatermark: watermark,
  });
  await scoped.wait((frame) => frame.t === "view.ready" && frame.epoch === 2);
  const resnapshotAt = scoped.frames.length;
  scoped.send({ t: "resnapshot" });
  await waitFor(
    () =>
      scoped.frames.slice(resnapshotAt).some((frame) =>
        frame.t === "index.snapshot" && frame.epoch === 2 &&
        frame.entries.some((entry) => entry.id === session.id)
      ),
    Boolean,
  );

  const renamed = "Hydration live-cut witness";
  const isRename = (frame: ServerFrame | undefined) =>
    frame?.t === "index.patch" &&
    frame.ops.some((op) =>
      op.op === "upsert" && op.entry.id === session.id &&
      op.entry.title === renamed
    );
  // Hold the exact rename publication's credit, so no unrelated digest patch
  // can advance this socket's emitted revision before the changed page.
  scoped.holdIndex = isRename;
  await legacy.rpc("session.rename", { sessionID: session.id, title: renamed });
  const indexPatch = await scoped.wait(isRename);
  assert(indexPatch.t === "index.patch");
  const task = await legacy.rpc<TaskRecord>("tasks.create", {
    directory: oc.directory,
    name: "Live hydration task",
  });
  const taskPatch = (frame: ServerFrame) =>
    frame.t === "inbox.patch" &&
    frame.ops.some((op) => op.op === "task.upsert" && op.task.id === task.id);
  const [live, oldLive] = await Promise.all([
    scoped.wait(taskPatch),
    legacy.wait(taskPatch),
  ]);
  assert(live.t === "inbox.patch" && oldLive.t === "inbox.patch");
  assertEquals(live.epoch, 2);
  assertEquals(oldLive.generation, legacyBaseline.generation);

  const scope: HydrationScope = { kind: "projectTasks", project: oc.directory };
  type Result = RpcResult<"hydration.check">["results"][number];
  const probe = async (peer: WsClient, validator?: string) =>
    (await peer.rpc<RpcResult<"hydration.check">>("hydration.check", {
      scopes: [{ scope, validator }],
    })).results[0];
  const page: Result = await waitFor(
    () => probe(scoped),
    (row) => row.kind === "changed",
  );
  assert(page.kind === "changed");
  assertEquals(page.page.rows.map((row) => row.id), [task.id]);
  assertEquals(page.page.asOf.inbox.generation, live.generation);
  assertEquals(
    page.page.asOf.inbox.revision,
    scoped.frames.filter((frame) => frame.t === "inbox.patch").at(-1)?.revision,
  );
  assertEquals(page.page.asOf.indexRevision, indexPatch.rev);
  assertEquals(
    scoped.frames.filter((frame) => frame.t === "hydration.attention").length,
    1,
  );
  assert(!scoped.frames.some((frame) => frame.t === "inbox.snapshot"));
  assert(!legacy.frames.some((frame) => frame.t === "hydration.attention"));

  // Scoped peers acquire Programs authority through their first roster answer.
  await scoped.rpc("hydration.check", {
    scopes: [{ scope: { kind: "programsAndProjects" } }],
  });
  const name = "Live hydration program";
  const program = await legacy.rpc<RpcResult<"programs.create">>(
    "programs.create",
    { name },
  );
  await scoped.wait((frame) =>
    frame.t === "programs" && frame.revision >= program.revision &&
    frame.programs.some((row) => row.id === program.id && row.name === name)
  );

  await Promise.all([scoped.close(), legacy.close()]);
  await app.restart();
  const resumed = new HydrationPeer(app.url);
  await resumed.connect(oc.directory, session.id);
  await resumed.wait((frame) => frame.t === "view.ready");
  const validator = page.page.validator;
  const unchanged = await waitFor(
    () => probe(resumed, validator),
    (row) => row.kind !== "unconfirmed",
  );
  assertEquals(unchanged, { kind: "unchanged", scope });
  assert(!resumed.frames.some((frame) => frame.t === "inbox.snapshot"));
});

// Keep the digest worker and its demand reads online, but park optional
// discovery before welcome and delay it beyond the read under test afterward.
const coldDigest = { background: false, idlems: 60_000 };

test("M: a scoped recent page includes a quiet pre-existing native session", async () => {
  const { oc, sidecar } = await nativeBehavior();
  const title = "Quiet before OTK starts";
  const quiet = await oc.createSession(title);
  const app = await sidecar({ digest: coldDigest });
  const scoped = new HydrationPeer(app.url);
  // No selected session, row lease, legacy peer, or explicit sessions.list.
  await scoped.connect(oc.directory);
  const attention = await scoped.wait((frame) =>
    frame.t === "hydration.attention"
  );
  assert(attention.t === "hydration.attention");
  assertEquals(attention.sessions, []);
  // `connected` follows native bootstrap and is also sent to late peers.
  await scoped.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  await scoped.wait((frame) => frame.t === "view.ready" && frame.epoch === 1);
  assert(!scoped.frames.some((frame) => frame.t === "inbox.snapshot"));

  const scope: HydrationScope = {
    kind: "recentSessions",
    project: oc.directory,
    n: 10,
  };
  const probe = async (peer: WsClient, validator?: string) => {
    const { results } = await peer.rpc<RpcResult<"hydration.check">>(
      "hydration.check",
      {
        scopes: [{ scope, ...(validator === undefined ? {} : { validator }) }],
      },
    );
    return results[0];
  };
  assertEquals(await probe(scoped), { kind: "unconfirmed", scope });
  const result = await waitFor(
    () => probe(scoped),
    (row) => row.kind !== "unconfirmed",
  );
  assertEquals(result.scope, scope);
  assert(result.kind === "changed", `Expected changed, got ${result.kind}`);
  assertEquals(
    result.page.rows.flatMap((row) =>
      row.kind === "session"
        ? [{
          id: row.id,
          directory: row.value.session.directory,
          title: row.value.session.title,
        }]
        : []
    ),
    [{ id: quiet.id, directory: oc.directory, title }],
  );
  const { validator } = result.page;
  assertEquals(await probe(scoped, validator), { kind: "unchanged", scope });

  await scoped.close();
  await app.restart();
  const restarted = new HydrationPeer(app.url);
  await restarted.connect(oc.directory);
  await restarted.wait((frame) =>
    frame.t === "view.ready" && frame.epoch === 1
  );
  assertEquals(await probe(restarted, validator), {
    kind: "unconfirmed",
    scope,
  });
  assertEquals(
    await waitFor(
      () => probe(restarted, validator),
      (row) => row.kind !== "unconfirmed",
    ),
    { kind: "unchanged", scope },
  );
  assert(!restarted.frames.some((frame) => frame.t === "inbox.snapshot"));
});

test("M: a scoped-only deep link admits its cold selected index row", async () => {
  const { oc, sidecar } = await nativeBehavior();
  const title = "Cold scoped deep link";
  const selected = await oc.createSession(title);
  const app = await sidecar({ digest: coldDigest });
  const scoped = new HydrationPeer(app.url);
  // A cold deep link knows the session ID, not its project or any row data.
  scoped.lease({ selected: selected.id, crumbs: [], rows: [] });
  await scoped.connect();
  const welcome = await scoped.wait((frame) => frame.t === "welcome");
  assert(welcome.t === "welcome");
  assertEquals(welcome.hydration, 1);
  await scoped.wait((frame) =>
    frame.t === "hydration.attention" && frame.epoch === 1
  );
  await scoped.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  await scoped.wait((frame) => frame.t === "view.ready" && frame.epoch === 1);
  assert(!scoped.frames.some((frame) => frame.t === "inbox.snapshot"));

  // entry() does not change the lease because this ID is already selected.
  const entry = await waitFor(() => scoped.entry(selected.id), (row) => !!row);
  assert(entry);
  assertEquals(
    { id: entry.id, directory: entry.directory, title: entry.title },
    { id: selected.id, directory: oc.directory, title },
  );
  const attentionAt = scoped.frames.findIndex((frame) =>
    frame.t === "hydration.attention"
  );
  const admittedAt = scoped.frames.findIndex((frame) =>
    frame.t === "index.snapshot"
      ? frame.entries.some(({ id }) => id === selected.id)
      : frame.t === "index.patch" &&
        frame.ops.some((op) =>
          op.op === "upsert" && op.entry.id === selected.id
        )
  );
  assert(attentionAt >= 0 && attentionAt < admittedAt);
  assertEquals(
    scoped.frames.filter((frame) => frame.t === "hydration.attention").length,
    1,
  );
  assert(!scoped.frames.some((frame) => frame.t === "inbox.snapshot"));
});

test("M: a cold scoped task page includes a quiet child in another checkout", async () => {
  const { oc, sidecar } = await nativeBehavior();
  const parent = await oc.createSession("Cold task root");
  const childDirectory = oc.directory + "/moved";
  const childTitle = "Quiet moved child";
  await Deno.mkdir(childDirectory);
  let childID: string;
  if (oc.kind === "opencode-v1") {
    const child = await oc.session<{ id: string }>("/session", {
      method: "POST",
      directory: childDirectory,
      body: { title: childTitle, parentID: parent.id },
    });
    childID = child.id;
  } else {
    const child = await oc.api.session.create({
      parentID: parent.nativeID,
      title: childTitle,
    });
    await oc.api.session.move({
      sessionID: child.id,
      directory: childDirectory,
    });
    await waitFor(
      () => oc.api.session.get({ sessionID: child.id }),
      (row) => row.location.directory === childDirectory,
    );
    childID = `opcv2-${child.id}`;
  }

  const app = await sidecar({ digest: coldDigest });
  const scoped = new HydrationPeer(app.url);
  await scoped.connect(); // Default lease: no project, selection, crumbs, or rows.
  const welcome = await scoped.wait((frame) => frame.t === "welcome");
  assert(welcome.t === "welcome");
  assertEquals(welcome.hydration, 1);
  await scoped.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  await scoped.wait((frame) => frame.t === "view.ready");

  const task = await scoped.rpc<TaskRecord>("tasks.create", {
    directory: oc.directory,
    name: "Cold task family",
  });
  const attached = await scoped.rpc<TaskRecord>("tasks.addSession", {
    id: task.id,
    sessionID: parent.id,
  });
  assertEquals(attached.sessions, [parent.id]);

  const scope: HydrationScope = { kind: "taskSessions", task: task.id };
  async function probe(validator?: string) {
    const { results } = await scoped.rpc<RpcResult<"hydration.check">>(
      "hydration.check",
      {
        scopes: [{ scope, ...(validator === undefined ? {} : { validator }) }],
      },
    );
    assertEquals(results.length, 1);
    return results[0];
  }

  assertEquals(await probe(), { kind: "unconfirmed", scope });
  const result = await waitFor(probe, (row) => row.kind !== "unconfirmed");
  assert(result.kind === "changed", `Expected changed, got ${result.kind}`);
  assertEquals(result.scope, scope);
  assertEquals(result.page.scope, scope);
  assertEquals(
    result.page.rows.map(({ id }) => id).sort(),
    [
      parent.id,
      childID,
    ].sort(),
  );
  for (const row of result.page.rows) {
    assert(row.kind === "session");
    const session = row.value.session;
    assertEquals(session.id, row.id);
    if (row.id === childID) assertEquals(session.parentID, parent.id);
    assertEquals(
      session.directory,
      row.id === parent.id ? oc.directory : childDirectory,
    );
    assertEquals(session.hierarchy?.membership, {
      kind: "assigned",
      taskID: task.id,
      taskDirectory: oc.directory,
      rootID: parent.id,
    });
  }
  assert(result.page.validator);
  assertEquals(await probe(result.page.validator), {
    kind: "unchanged",
    scope,
  });
  assert(!scoped.frames.some((frame) => frame.t === "inbox.snapshot"));
});
