// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import {
  ascendingID,
  type ContentSession,
  type PromptInput,
  PROTOCOL_VERSION,
  type SessionMetadata,
} from "@otk/protocol";
import {
  OtkDb,
  promptLedgerMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { startApplication } from "../../../application.ts";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { MigratingSessions } from "../../../core/requests/migrating.ts";
import { startInstance } from "../../../core/service.ts";
import { TranscriptPublication } from "../../../core/transcript-publication.ts";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import { prepareTerminalCreate } from "../../../core/features/terminals.ts";
import { RequestHandles } from "../../../core/features/request-handles.ts";
import type { ProcessInfo } from "../../../core/terminals/frames.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { tempDir, test } from "../../support/resources.ts";
import { WsClient } from "../../support/ws-client.ts";
import { cfg, fixture } from "./support.ts";
import { stub } from "./rpc_test.ts";

const directory = "/project";
const sessionA = "tstv1-move-a";
const sessionStay = "tstv1-stay-b";

function row(id: string): SessionMetadata {
  return {
    id,
    projectID: "project",
    directory,
    title: id,
    timeCreated: 1,
    timeUpdated: 2,
    status: "idle",
    activityAuthority: "current",
    archived: false,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

function contentSession(id: string, title = id): ContentSession {
  return {
    id,
    projectID: "project",
    directory,
    title,
    time: { created: 1, updated: 2 },
    archived: false,
  };
}

async function settings() {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  return config;
}

function makeInstanceHarness(
  name: string,
  publication: TranscriptPublication,
  options?: {
    onRename?: (id: string, title: string) => void;
    onPrompt?: (input: PromptInput) => void;
    onAnswerQuestion?: (id: string, answers?: string[][]) => void;
    onFormReply?: (id: string, answer: unknown) => void;
    onGetSession?: (id: string) => Promise<ContentSession>;
  },
) {
  let sink!: HarnessSink;
  const subscriptions: [string, number][] = [];
  const harness: Harness = {
    core: {
      kind: "fixture",
      version: "1",
      start(target) {
        sink = target;
        publication.bind((id, op, clock) => target.content(id, op, clock));
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions(id, count) {
        subscriptions.push([id, count]);
        publication.subscriptions(id, count);
      },
      resumeTranscript(id, from) {
        return publication.replay.since(id, from);
      },
      identities: (ids) =>
        Promise.resolve(ids.map((id) => ({ id, directory }))),
      getSession: (id) =>
        options?.onGetSession
          ? options.onGetSession(id)
          : Promise.resolve(contentSession(id)),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: name }),
      listMessages: (id) =>
        Promise.resolve({
          ...fixturePage(id),
          version: publication.replay.version(id),
          clock: publication.replay.clock(id),
          from: publication.replay.clock(id),
          session: { ...contentSession(id), owner: name },
        }),
      createSession: () => Promise.resolve(contentSession(`${name}-created`)),
    },
    capabilities: {
      sessionActions: {
        fork: (id) => Promise.resolve(contentSession(`${id}-fork`)),
        rename: (id, title) => {
          options?.onRename?.(id, title);
          return Promise.resolve(contentSession(id, title));
        },
        compact: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
      prompt: {
        prompt(input) {
          options?.onPrompt?.(input);
          return Promise.resolve({
            state: "started",
            messageID: input.messageID ?? ascendingID("msg"),
          });
        },
        abort: () => Promise.resolve(),
      },
      questions: {
        listQuestions: () => Promise.resolve([]),
        answerQuestion(id, answers) {
          options?.onAnswerQuestion?.(id, answers);
          return Promise.resolve();
        },
      },
      forms: {
        list: () => Promise.resolve([]),
        watch: () => () => {},
        reply(id, answer) {
          options?.onFormReply?.(id, answer);
          return Promise.resolve();
        },
        cancel: () => Promise.resolve(),
      },
      containerTerminal: {
        status: () => ({ available: true }),
        launch: (cwd) => ({
          argv: ["/bin/sh", "-c", `cd ${cwd} && echo ${name}`] as const,
        }),
      },
    },
  };
  return {
    harness,
    publication,
    subscriptions,
    get sink() {
      return sink;
    },
  };
}

test("InstanceRuntime.hasActiveEffect and releaseSessionTranscript are exact and per-session", () => {
  const pub = new TranscriptPublication(fixtureMessagePolicy);
  const instances = InstanceRegistry.standalone(stub(), pub);
  const runtime = instances.default;

  assertEquals(runtime.hasActiveEffect(), false);
  assertEquals(runtime.hasActiveEffect(sessionA), false);

  const releaseA = runtime.trackNativeEffect("req-1", sessionA);
  const releaseAnon = runtime.trackNativeEffect("req-2");
  assertEquals(runtime.hasActiveEffect(), true);
  assertEquals(runtime.hasActiveEffect(sessionA), true);
  assertEquals(runtime.hasActiveEffect("req-1"), true);
  assertEquals(runtime.hasActiveEffect("req-2"), true);
  assertEquals(runtime.hasActiveEffect(sessionStay), false);

  releaseA();
  assertEquals(runtime.hasActiveEffect(sessionA), false);
  assertEquals(runtime.hasActiveEffect("req-1"), false);
  assertEquals(runtime.hasActiveEffect("req-2"), true);
  releaseAnon();
  assertEquals(runtime.hasActiveEffect(), false);

  // Per-session release resets only sessionA without disturbing sessionStay.
  pub.subscriptions(sessionA, 1);
  pub.subscriptions(sessionStay, 1);
  pub.open(sessionA, "m1", { id: "p1", kind: "text", synthetic: false }, "a");
  pub.open(
    sessionStay,
    "m2",
    { id: "p2", kind: "text", synthetic: false },
    "b",
  );
  const stayClockBefore = pub.replay.clock(sessionStay);
  const stayVersionBefore = pub.replay.version(sessionStay);
  const aVersionBefore = pub.replay.version(sessionA);

  runtime.releaseSessionTranscript(sessionA);
  assertEquals(pub.part(sessionA, "m1", "p1"), undefined);
  assert(pub.part(sessionStay, "m2", "p2"));
  assertEquals(pub.replay.clock(sessionStay), stayClockBefore);
  assertEquals(pub.replay.version(sessionStay), stayVersionBefore);
  assertEquals(
    pub.replay.version(sessionA).revision,
    aVersionBefore.revision + 1,
  );
  assertEquals(pub.replay.version(sessionA).generation, 0);
  pub.stop();
});

test("MigratingSessions reference counts begin/end, wakes waiters, notifies observers and honors abort", async () => {
  const migrating = new MigratingSessions();
  const released: string[][] = [];
  const stop = migrating.observeRelease((ids) => released.push([...ids]));
  try {
    assertEquals(migrating.isMigrating(sessionA), false);
    await migrating.wait(sessionA);

    const releaseFirst = migrating.begin([sessionA, sessionStay]);
    migrating.begin([sessionA]);
    assertEquals(migrating.isMigrating(sessionA), true);
    assertEquals(migrating.isMigrating(sessionStay), true);

    const aborted = new AbortController();
    const abortedWait = migrating.wait(sessionA, aborted.signal);
    aborted.abort(new Error("cancelled"));
    await assertRejects(() => abortedWait, Error, "cancelled");

    let wokeA = false;
    let wokeStay = false;
    const waitA = migrating.wait(sessionA).then(() => {
      wokeA = true;
    });
    const waitStay = migrating.wait(sessionStay).then(() => {
      wokeStay = true;
    });

    // Ending first hold releases sessionStay (count 1->0) but keeps sessionA (count 2->1).
    releaseFirst();
    await waitStay;
    assertEquals(wokeStay, true);
    assertEquals(wokeA, false);
    assertEquals(migrating.isMigrating(sessionA), true);
    assertEquals(released, [[sessionStay]]);

    // Ending second hold releases sessionA.
    migrating.end([sessionA]);
    await waitA;
    assertEquals(wokeA, true);
    assertEquals(migrating.isMigrating(sessionA), false);
    assertEquals(released, [[sessionStay], [sessionA]]);
  } finally {
    stop();
  }
});

test("MigratingSessions parks session RPCs and question/form replies before target pinning and re-resolves new owner", async () => {
  const config = await settings();
  const events: string[] = [];
  const pubA = new TranscriptPublication(fixtureMessagePolicy);
  const pubB = new TranscriptPublication(fixtureMessagePolicy);
  const gen1 = makeInstanceHarness("gen1", pubA, {
    onRename: (id, title) => events.push(`gen1:rename:${id}:${title}`),
    onPrompt: (input) => events.push(`gen1:prompt:${input.sessionID}`),
    onAnswerQuestion: (id) => events.push(`gen1:question:${id}`),
    onFormReply: (id) => events.push(`gen1:form:${id}`),
  });
  const gen2 = makeInstanceHarness("gen2", pubB, {
    onRename: (id, title) => events.push(`gen2:rename:${id}:${title}`),
    onPrompt: (input) => events.push(`gen2:prompt:${input.sessionID}`),
    onAnswerQuestion: (id) => events.push(`gen2:question:${id}`),
    onFormReply: (id) => events.push(`gen2:form:${id}`),
  });
  const instances = new InstanceRegistry(
    { id: "gen1", kind: "fixture" },
    gen1.harness,
    undefined,
    false,
    pubA,
  );
  const second = instances.add(
    { id: "gen2", kind: "fixture" },
    gen2.harness,
    undefined,
    pubB,
  );
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(
      second,
      app.index,
      app.ownership,
      app.connections,
      app.connections.sources,
      false,
      undefined,
      app.requests,
    );
    gen1.sink.connection("connected");
    gen2.sink.connection("connected");
    gen1.sink.indexUpsert(row(sessionA));

    const client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
    try {
      await client.connect(directory, sessionA);
      client.send({ t: "subscribe", sessionID: sessionA });
      await client.rpc("session.messages", { sessionID: sessionA });

      // Publish a question + form on gen1 so RequestHandles maps handles -> sessionA.
      gen1.sink.content(sessionA, {
        op: "question.upsert",
        request: {
          id: "q-native-1",
          sessionID: sessionA,
          questions: [{
            text: "Proceed?",
            header: "Confirm",
            options: [],
            multiple: false,
            custom: false,
          }],
        },
      });
      gen1.sink.content(sessionA, {
        op: "form.upsert",
        request: {
          id: "f-native-1",
          directory,
          title: "Input",
          owner: { kind: "session", sessionID: sessionA },
          fields: [{ key: "x", title: "X", type: "string" }],
        },
      });
      await client.rpc("session.messages", { sessionID: sessionA });
      const qFrame = client.frames.find((f) =>
        f.t === "content" && f.event.op === "question.upsert"
      );
      const fFrame = client.frames.find((f) =>
        f.t === "content" && f.event.op === "form.upsert"
      );
      assert(qFrame?.t === "content" && qFrame.event.op === "question.upsert");
      assert(fFrame?.t === "content" && fFrame.event.op === "form.upsert");
      const qHandle = qFrame.event.request.id;
      const fHandle = fFrame.event.request.id;

      // Begin migration fence for sessionA.
      app.migrating.begin([sessionA]);

      // Fire session-scoped RPCs + resource-only question/form replies while migrating.
      const renameCall = client.rpc("session.rename", {
        sessionID: sessionA,
        title: "After drain",
      });
      const promptCall = client.rpc("session.prompt", {
        sessionID: sessionA,
        mode: "normal",
        parts: [{ kind: "text", text: "hello gen2" }],
      });
      const questionCall = client.rpc("question.reply", {
        requestID: qHandle,
        answers: [["yes"]],
      });
      const formCall = client.rpc("form.reply", {
        requestID: fHandle,
        answer: { x: "ok" },
      });

      // Give coordinator a tick — nothing may dispatch to gen1 while fenced.
      await new Promise((r) => setTimeout(r, 25));
      assertEquals(events, []);

      // Transfer ownership atomically, then release the migration fence.
      app.ownership.transfer([sessionA], "gen1", "gen2");
      app.migrating.end([sessionA]);

      await Promise.all([renameCall, promptCall, questionCall, formCall]);

      // Session-scoped RPCs re-resolved to gen2 (never failed with session.owner!).
      assert(events.includes(`gen2:rename:${sessionA}:After drain`));
      assert(events.includes(`gen2:prompt:${sessionA}`));
      assert(!events.some((e) => e.startsWith("gen1:rename")));
      assert(!events.some((e) => e.startsWith("gen1:prompt")));
      // Question and form replies were parked until release and completed cleanly.
      assert(events.includes("gen1:question:q-native-1"));
      assert(events.includes("gen1:form:f-native-1"));
    } finally {
      await client.close();
    }
  } finally {
    pubA.stop();
    pubB.stop();
    await app.stop();
  }
});

test("PromptLedger holds prompts with session-operation while migrating and delivers to new owner after release", async () => {
  const db = new OtkDb(
    await tempDir("ledger-migrate-"),
    [sessionOwnersMigrations, promptLedgerMigrations],
    { busyms: 5000 },
  );
  const delivered: string[] = [];
  const checkBranchGate = Promise.withResolvers<void>();
  let holdBranchRead = false;
  const pubA = new TranscriptPublication(fixtureMessagePolicy);
  const pubB = new TranscriptPublication(fixtureMessagePolicy);
  const gen1 = makeInstanceHarness("gen1", pubA, {
    onPrompt: (input) => delivered.push(`gen1:${input.messageID}`),
    onGetSession: async (id) => {
      if (holdBranchRead) {
        holdBranchRead = false;
        await checkBranchGate.promise;
      }
      return contentSession(id);
    },
  });
  const gen2 = makeInstanceHarness("gen2", pubB, {
    onPrompt: (input) => delivered.push(`gen2:${input.messageID}`),
  });
  const instances = new InstanceRegistry(
    { id: "gen1", kind: "fixture" },
    gen1.harness,
    undefined,
    false,
    pubA,
  );
  const second = instances.add(
    { id: "gen2", kind: "fixture" },
    gen2.harness,
    undefined,
    pubB,
  );
  await instances.default.start({} as HarnessSink);
  await second.start({} as HarnessSink);
  instances.default.connectionState = "connected";
  second.connectionState = "connected";
  const index = new IndexStore();
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(owners, "gen1");
  owners.scope(instances.default.publication()).claim(sessionA);
  index.upsertMetadata({ ...row(sessionA), owner: "gen1" });
  const rpc = new RpcRegistry(gen1.harness, db);
  rpc.bindSessions(instances, owners);
  const ledger = new PromptLedger(rpc, index, () => {});
  // Minimal lane adapter matching RequestCoordinator.sessionEffect + sessionEffectPending.
  const lane = {
    sessionEffectPending: () => false,
    listenSessionEffectSettled: () => () => {},
    sessionEffect: <T>(
      _principal: string,
      _sessionID: string,
      _signal: AbortSignal,
      run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<T>,
    ) => run((ready) => ready),
  };
  ledger.start(
    lane as unknown as import("../../../core/requests/coordinator.ts").RequestCoordinator,
    "local",
  );
  try {
    // 1. Prompt enqueued while already migrating is held with "session-operation".
    rpc.migrating.begin([sessionA]);
    const msg1 = ascendingID("msg");
    await rpc.dispatch("session.outbox.enqueue", {
      sessionID: sessionA,
      messageID: msg1,
      mode: "normal",
      parts: [{ kind: "text", text: "queued during drain" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    const heldStatus = await rpc.dispatch("session.outbox.status", {
      sessionID: sessionA,
      messageID: msg1,
    }) as { state: { phase: string; reason?: string } };
    assertEquals(heldStatus.state, {
      phase: "waiting",
      reason: "session-operation",
    });
    assertEquals(delivered, []);

    // Transfer ownership and release fence -> wakes and delivers to gen2!
    owners.transfer([sessionA], "gen1", "gen2");
    rpc.migrating.end([sessionA]);
    await new Promise((r) => setTimeout(r, 25));
    assertEquals(delivered, [`gen2:${msg1}`]);

    // 2. Race: migration begins while #checkBranch yields inside the session lane!
    owners.transfer([sessionA], "gen2", "gen1");
    holdBranchRead = true;
    const msg2 = ascendingID("msg");
    await rpc.dispatch("session.outbox.enqueue", {
      sessionID: sessionA,
      messageID: msg2,
      mode: "normal",
      parts: [{ kind: "text", text: "raced checkBranch" }],
    });
    await new Promise((r) => setTimeout(r, 15));
    // Start migrating while gen1.getSession is still pending.
    rpc.migrating.begin([sessionA]);
    checkBranchGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    // Must NOT have dispatched to gen1; must be held with "session-operation".
    assertEquals(delivered, [`gen2:${msg1}`]);
    const racedStatus = await rpc.dispatch("session.outbox.status", {
      sessionID: sessionA,
      messageID: msg2,
    }) as { state: { phase: string; reason?: string } };
    assertEquals(racedStatus.state, {
      phase: "waiting",
      reason: "session-operation",
    });

    // Finish transfer to gen2 and release -> delivers msg2 to gen2.
    owners.transfer([sessionA], "gen1", "gen2");
    rpc.migrating.end([sessionA]);
    await new Promise((r) => setTimeout(r, 25));
    assertEquals(delivered, [`gen2:${msg1}`, `gen2:${msg2}`]);
  } finally {
    ledger.close();
    await second.stop();
    await instances.default.stop();
    pubA.stop();
    pubB.stop();
    await db.close();
  }
});

test("prepareTerminalCreate waits out migration and re-resolves container PTY target", async () => {
  const db = new OtkDb(
    await tempDir("term-migrate-"),
    [sessionOwnersMigrations],
    { busyms: 5000 },
  );
  const pubA = new TranscriptPublication(fixtureMessagePolicy);
  const pubB = new TranscriptPublication(fixtureMessagePolicy);
  const gen1 = makeInstanceHarness("gen1", pubA);
  const gen2 = makeInstanceHarness("gen2", pubB);
  const instances = new InstanceRegistry(
    { id: "gen1", kind: "fixture" },
    gen1.harness,
    undefined,
    false,
    pubA,
  );
  const second = instances.add(
    { id: "gen2", kind: "fixture" },
    gen2.harness,
    undefined,
    pubB,
  );
  await instances.default.start({} as HarnessSink);
  await second.start({} as HarnessSink);
  instances.default.connectionState = "connected";
  second.connectionState = "connected";
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  owners.scope(instances.default.publication()).claim(sessionA);
  const rpc = new RpcRegistry(gen1.harness, db);
  rpc.bindSessions(instances, owners);

  const preparedCalls: (string | undefined)[] = [];
  const firstGate = Promise.withResolvers<void>();
  let holdFirst = true;
  const fakeHost = {
    async prepareCreate(
      _sessionID: string,
      _cwd: string,
      _cols: number,
      _rows: number,
      container?: { argv: readonly [string, ...string[]]; instance: string },
    ) {
      preparedCalls.push(container?.instance);
      if (holdFirst) {
        holdFirst = false;
        await firstGate.promise;
      }
      return () =>
        Promise.resolve({
          id: 1,
          group_id: "",
          started_at: 1,
          lifecycle: { status: "running" },
          pty: { title: "sh", foreground_process: "sh", cols: 80, rows: 24 },
        } as unknown as ProcessInfo);
    },
  };

  try {
    // Start prepareTerminalCreate on gen1; migration begins while host.prepareCreate yields.
    const pinned: string[] = [];
    const ctx = {
      ...rpc.context,
      execution: {
        signal: new AbortController().signal,
        key: { clientID: "c", key: "k", window: "w" },
        progress() {},
        beforeEffect: () => Promise.resolve(),
        checkpoint: () => Promise.resolve(),
        local: () => {
          throw new Error("unused");
        },
        pinInstance: (id: string) => {
          pinned.push(id);
        },
      },
    };
    const pending = prepareTerminalCreate(ctx, rpc.migrating, fakeHost, {
      sessionID: sessionA,
      cols: 80,
      rows: 24,
      target: "container",
    });
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(preparedCalls, ["gen1"]);
    assertEquals(pinned, []);

    // Migration begins while daemon preparation is yielded, transfers to gen2, then ends.
    rpc.migrating.begin([sessionA]);
    firstGate.resolve();
    await new Promise((r) => setTimeout(r, 15));
    // Must not have pinned gen1 or resolved yet.
    assertEquals(pinned, []);

    owners.transfer([sessionA], "gen1", "gen2");
    rpc.migrating.end([sessionA]);
    const prepared = await pending;
    assertEquals(prepared.scope.instance, "gen2");
    assertEquals(preparedCalls, ["gen1", "gen2"]);
    assertEquals(pinned, ["gen2"]);
  } finally {
    await second.stop();
    await instances.default.stop();
    pubA.stop();
    pubB.stop();
    await db.close();
  }
});

test("Connections.transferSessionOwner flushes index.patch before owner-changed invalidation and rebinds live & handover subscriptions", async () => {
  const config = await settings();
  const pubA = new TranscriptPublication(fixtureMessagePolicy);
  const pubB = new TranscriptPublication(fixtureMessagePolicy);
  const gen1 = makeInstanceHarness("gen1", pubA);
  const gen2 = makeInstanceHarness("gen2", pubB);
  const instances = new InstanceRegistry(
    { id: "gen1", kind: "fixture" },
    gen1.harness,
    undefined,
    false,
    pubA,
  );
  const second = instances.add(
    { id: "gen2", kind: "fixture" },
    gen2.harness,
    undefined,
    pubB,
  );
  const app = await startApplication(config, instances, config.state.path);
  try {
    await startInstance(second, app.index, app.ownership, app.connections);
    gen1.sink.connection("connected");
    gen2.sink.connection("connected");
    gen1.sink.indexUpsert(row(sessionA));
    gen1.sink.indexUpsert(row(sessionStay));

    // Seed streaming text on both sessions on gen1 so we can prove per-session reset.
    const base = `http://127.0.0.1:${app.server.addr.port}`;
    const live = new WsClient(base);
    try {
      live.lease({
        directory,
        selected: sessionA,
        crumbs: [],
        rows: [sessionA, sessionStay],
      });
      await live.connect();
      live.send({ t: "subscribe", sessionID: sessionA });
      live.send({ t: "subscribe", sessionID: sessionStay });
      await live.rpc("session.messages", { sessionID: sessionA });
      await live.rpc("session.messages", { sessionID: sessionStay });

      pubA.open(
        sessionA,
        "mA",
        { id: "pA", kind: "text", synthetic: false },
        "old",
      );
      pubA.open(
        sessionStay,
        "mStay",
        { id: "pStay", kind: "text", synthetic: false },
        "keep",
      );
      const stayClock = pubA.replay.clock(sessionStay);

      // Wait for initial snapshot/applied credit barrier.
      await live.wait((f) => f.t === "index.snapshot");
      await live.rpc("session.messages", { sessionID: sessionStay });
      const beforeCount = live.frames.length;

      // Transfer sessionA from gen1 -> gen2 while live is subscribed.
      app.ownership.transfer([sessionA], "gen1", "gen2");
      await live.rpc("session.messages", { sessionID: sessionA });

      const afterFrames = live.frames.slice(beforeCount);
      const patchIdx = afterFrames.findIndex((f) =>
        f.t === "index.patch" &&
        f.ops.some((op) =>
          op.op === "upsert" && op.entry.id === sessionA &&
          op.entry.owner === "gen2"
        )
      );
      const invIdx = afterFrames.findIndex((f) =>
        f.t === "transcript.invalidated" && f.sessionID === sessionA
      );
      assert(patchIdx >= 0, "expected index.patch upsert with new owner");
      assert(invIdx >= 0, "expected transcript.invalidated for sessionA");
      assert(
        patchIdx < invIdx,
        `expected index.patch (${patchIdx}) before transcript.invalidated (${invIdx})`,
      );
      assertEquals(afterFrames[invIdx], {
        t: "transcript.invalidated",
        sessionID: sessionA,
        instanceID: "gen2",
        fromInstanceID: "gen1",
        reason: "owner-changed",
        version: { generation: 0, revision: 1 },
      });

      // gen1 released sessionA (0) and reset its publication ONLY; sessionStay untouched!
      assertEquals(gen1.subscriptions.at(-1), [sessionA, 0]);
      assertEquals(gen2.subscriptions.at(-1), [sessionA, 1]);
      assertEquals(pubA.part(sessionA, "mA", "pA"), undefined);
      assert(pubA.part(sessionStay, "mStay", "pStay"));
      assertEquals(pubA.replay.clock(sessionStay), stayClock);
      assert(
        !afterFrames.some((f) =>
          f.t === "transcript.invalidated" && f.sessionID === sessionStay
        ),
      );
    } finally {
      await live.close();
    }

    // Detached handover rebinding: connect with transcriptResume, subscribe to sessionStay,
    // close socket (enters #handovers on gen1), transfer sessionStay to gen2 ->
    // gen1 releases (0), gen2 acquires (1).
    const handoverClient = new WsClient(base);
    await new Promise<void>((resolve, reject) => {
      handoverClient.ws.once("open", () => resolve());
      handoverClient.ws.once("error", reject);
    });
    handoverClient.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      transcriptResume: true,
      view: {
        epoch: 0,
        directory,
        selected: sessionStay,
        crumbs: [],
        rows: [sessionStay],
      },
    });
    await handoverClient.wait((f) => f.t === "welcome");
    handoverClient.send({ t: "subscribe", sessionID: sessionStay });
    await handoverClient.rpc("session.messages", { sessionID: sessionStay });
    gen1.subscriptions.length = 0;
    gen2.subscriptions.length = 0;
    await handoverClient.close();
    await new Promise((r) => setTimeout(r, 20));
    // Still in handover window: gen1 has not been unsubscribed yet.
    assertEquals(gen1.subscriptions, []);

    app.ownership.transfer([sessionStay], "gen1", "gen2");
    assertEquals(gen1.subscriptions, [[sessionStay, 0]]);
    assertEquals(gen2.subscriptions, [[sessionStay, 1]]);
  } finally {
    pubA.stop();
    pubB.stop();
    await app.stop();
  }
});

test("RequestHandles.sessionFor resolves both qualified and raw handles back to their session", () => {
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const second = instances.add({ id: "gen2", kind: "stub" }, stub());
  const handles = new RequestHandles(instances);
  const pub = second.publication();
  const wrapped = handles.id(pub, "question", "q-1", sessionA);
  assertEquals(handles.sessionFor(wrapped), sessionA);
  assertEquals(handles.sessionFor("q-1"), sessionA);
  const wrappedForm = handles.form(pub, {
    id: "f-1",
    directory,
    title: "T",
    owner: { kind: "session", sessionID: sessionStay },
    fields: [],
  });
  assertEquals(handles.sessionFor(wrappedForm.id), sessionStay);
  assertEquals(handles.sessionFor("f-1"), sessionStay);
});
