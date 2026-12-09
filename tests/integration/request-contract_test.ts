// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { RequestTracker, Rpc } from "@otk/client";
import {
  ascendingID,
  type DirectoryCatalogKinds,
  type FormRequest,
  type LoadCoverage,
  OperationFailure,
  type ProjectDefault,
  type QuestionRequest,
  type RequestEvent,
  type RequestPolicy,
  type RpcResult,
  type TaskDestination,
  type TaskRecord,
} from "@otk/protocol";
import type { Harness } from "@otk/harness";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Requests,
  requestsMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { IndexStore, RequestCoordinator, RpcRegistry } from "../../core/mod.ts";
import { InboxFeature } from "../../core/features/inbox.ts";
import { RequestAttention } from "../../core/features/request-attention.ts";
import { StorageRequests } from "../../core/requests/storage.ts";
import {
  browserScenarioPath,
  BrowserV2Native,
} from "../support/browser-native.ts";
import { cfg } from "../support/config.ts";
import { heldNativeLanes } from "../support/held-native-lanes.ts";
import { serve } from "../support/http.ts";
import { nativeFixture } from "../support/native-fixture.ts";
import { waitFor } from "../support/opencode.ts";
import { tempDir, test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "probe.native": { params: { value: string }; result: null };
    "probe.read": { params: { value: string }; result: string };
  }
}
const policy: RequestPolicy = {
  windowms: 10000,
  retentionms: 10000,
  maxpending: 8,
  inputbytes: 10000,
  resultbytes: 100,
  resumebatch: 2,
  sweepbatch: 2,
  livenessms: 5,
  stoppingms: 5,
};
const recipient = (events: RequestEvent[]) => ({
  send: (event: RequestEvent) => {
    events.push(event);
  },
  lease: {
    id: crypto.randomUUID(),
    signal: new AbortController().signal,
    defer() {},
  },
});

test("socket transcript admission shares duplicates and reserves current capacity from explicit legacy reads", async () => {
  const f = await nativeFixture();
  const { oc } = f;
  const [warm, queued, selected] = await Promise.all(
    ["Held legacy body", "Queued legacy body", "Selected on another socket"]
      .map(
        (title) => oc.createSession(title),
      ),
  );
  const gate = heldNativeLanes(oc);
  const app = await f.sidecar({
    harness: { url: gate.url, ...gate.harness },
    requests: { maxpending: 1 },
  });
  const old = new WsClient(app.url), current = new WsClient(app.url);
  const accepted = () =>
    old.frames.filter((frame) => frame.t === "request.accepted").filter((
      frame,
    ) => !frame.replayed);
  const settled = () =>
    old.frames.filter((frame) => frame.t === "request.result");
  const results: Promise<unknown>[] = [];
  const read = (socket: WsClient, sessionID: string) => {
    const result = socket.rpc("session.messages", { sessionID });
    results.push(result);
    void result.catch(() => {});
    return result;
  };
  try {
    await old.connect();
    await current.connect(oc.directory, selected.id);
    await current.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    gate.arm("native-digest", warm.nativeID);
    const first = read(old, warm.id);
    await waitFor(gate.observe, (state) => state?.pending === true);
    const duplicate = read(old, warm.id);
    await waitFor(
      () => accepted().length,
      (count) => count === 2,
    );
    const consumers = accepted().map(({ ref }) => ref);
    assertEquals(new Set(consumers.map(({ id }) => id)).size, 2);
    assertEquals(new Set(consumers.map(({ key }) => key)).size, 2);
    const next = read(old, queued.id);
    await read(current, selected.id);
    assertEquals(gate.observe()?.pending, true);
    const health = await fetch(`${app.url}/api/health`);
    assertEquals(health.ok, true);
    await health.body?.cancel();
    assertEquals(
      old.frames.filter((frame) => frame.t === "request.accepted").length,
      2,
    );
    assertEquals(
      old.frames.some((frame) => frame.t === "request.rejected"),
      false,
    );
    assertEquals(settled(), []);
    gate.release();
    assertEquals(await first, await duplicate);
    await next;
    assertEquals(
      old.frames.filter((frame) => frame.t === "request.accepted").length,
      3,
    );
    assertEquals(accepted().slice(0, 2).map(({ ref }) => ref), consumers);
    assertEquals(
      settled().map(({ ref }) => ref),
      accepted().map(({ ref }) => ref),
    );
  } catch (error) {
    const summarize = (client: WsClient) =>
      client.frames
        .filter((frame) => frame.t.startsWith("request."));
    throw new Error(
      JSON.stringify({
        nativeHold: gate.observe(),
        warm: summarize(old),
        selected: summarize(current),
      }),
      { cause: error },
    );
  } finally {
    gate.release();
    await Promise.allSettled(results);
    await Promise.all([old.close(), current.close()]);
    await f.stop();
  }
});

test("a server finish after the lease watermark reserves attention only for the declaring socket", async () => {
  const f = await nativeFixture();
  const { oc, fake } = f;
  const warm = await oc.createSession("Held explicit legacy body");
  const finished = await oc.createSession("Finished during disconnect");
  const paths: string[] = [];
  const gate = heldNativeLanes(oc, (url) => {
    if (url.href.includes(finished.nativeID)) paths.push(url.pathname);
  });
  const app = await f.sidecar({
    harness: { url: gate.url, ...gate.harness },
    requests: { maxpending: 1 },
  });
  const legacy = new WsClient(app.url), modern = new WsClient(app.url);
  const results: Promise<unknown>[] = [];
  let stage = "initialization";
  const queue = (peer: WsClient, id: string) => {
    const result = peer.rpc<{ load: LoadCoverage }>("session.messages", {
      sessionID: id,
    });
    results.push(result);
    void result.catch(() => {});
    return result;
  };
  try {
    const attentionWatermark = Date.now();
    modern.lease({
      directory: oc.directory,
      rows: [finished.id],
      crumbs: [],
      attentionWatermark,
    });
    await Promise.all([legacy.connect(), modern.connect()]);
    await modern.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    fake.queue({ chunks: ["Finished while you were away."] });
    stage = "native finish publication";
    await oc.prompt(finished.id, "Finish this session.");
    await waitFor(
      async () =>
        (await modern.rpc<Record<string, number>>("sessions.finishes", {}))[
          finished.id
        ] ?? 0,
      (time) => time > attentionWatermark,
    );
    gate.arm("native-digest", warm.nativeID);
    stage = "explicit legacy native read held";
    const held = queue(legacy, warm.id);
    await waitFor(gate.observe, (state) => state?.pending === true);
    const oldFinish = queue(legacy, finished.id);
    stage = "modern finish admitted and read while the legacy body stays held";
    const newFinish = await queue(modern, finished.id);
    assertEquals(gate.observe()?.pending, true);
    assertEquals(
      legacy.frames.filter((frame) => frame.t === "request.accepted").length,
      1,
    );
    assertEquals(
      legacy.frames.filter((frame) => frame.t === "request.result"),
      [],
    );
    gate.release();
    stage = "legacy settlement";
    const { load: { id: oldLoadID, ...oldLoad }, ...oldTranscript } =
      await oldFinish;
    const { load: { id: newLoadID, ...newLoad }, ...newTranscript } = newFinish;
    assert(oldLoadID && newLoadID && oldLoadID !== newLoadID);
    assertEquals(oldLoad, newLoad);
    assertEquals(oldTranscript, newTranscript);
    await held;
    assertEquals(
      legacy.frames.filter((frame) => frame.t === "request.accepted").length,
      2,
    );
    const keys = legacy.frames.flatMap((frame) =>
      frame.t === "request.accepted" && !frame.replayed ? [frame.ref.key] : []
    );
    assertEquals(new Set(keys).size, 2);
    assertEquals(
      legacy.frames.flatMap((frame) =>
        frame.t === "request.result" ? [frame.ref.key] : []
      ),
      keys,
    );
    assertEquals(
      [...legacy.frames, ...modern.frames].filter((frame) =>
        frame.t === "request.rejected"
      ),
      [],
    );
  } catch (cause) {
    const admission = (peer: WsClient) =>
      peer.frames.filter((frame) =>
        frame.t === "request.accepted" || frame.t === "request.progress" ||
        frame.t === "request.rejected"
      ).slice(-12);
    throw new Error(
      JSON.stringify({
        stage,
        hold: gate.observe(),
        paths,
        modern: admission(modern),
        legacy: admission(legacy),
      }),
      { cause },
    );
  } finally {
    gate.release();
    await Promise.allSettled(results);
    await Promise.all([legacy.close(), modern.close()]);
    await f.stop();
  }
});

test("authoritative finish attention compares both the lease watermark and the last seen terminal", async () => {
  const db = new OtkDb(await tempDir("request-attention-"), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const registry = new RpcRegistry({} as Harness, db);
  const finishes = new Finishes(db), seen = new Seen(db);
  const index = new IndexStore();
  const id = "tstv1-finish";
  finishes.observe(id, 200);
  seen.acknowledge("local", id, 198);
  const inbox = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen,
      finishes,
      templates: new ProjectTemplates(db),
    },
    index,
    "local",
    () => Promise.resolve([]),
  );
  const attention = new RequestAttention(index, () => false, {
    transcriptFinish: (id, after) => inbox.transcriptFinish(id, after),
  });
  registry.attentionKinds = (id, watermark) =>
    attention.attentionOf(id, watermark);
  try {
    assertEquals(registry.attentionKinds(id), []);
    assertEquals(registry.attentionKinds(id, 200), []);
    assertEquals(registry.attentionKinds(id, 201), []);
    assertEquals(registry.attentionKinds(id, 199), ["finished"]);
    assertEquals(registry.attentionKinds(id, 197), ["finished"]);
    seen.acknowledge("local", id, 200);
    assertEquals(registry.attentionKinds(id, 199), []);
    finishes.observe(id, 201);
    assertEquals(registry.attentionKinds(id, 200), ["finished"]);
  } finally {
    attention.close();
    inbox.close();
    db.close();
  }
});

test("native saturation gate: answer, Send and catalog publication precede background release", async () => {
  const f = await nativeFixture({ bash: "ask" });
  const { oc } = f;
  const held = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const asking = await oc.createSession("Needs answer");
  const declining = await oc.createSession("Needs a rejection");
  const permission = await oc.createSession("Needs permission");
  const background = await oc.createSession("Background transcript");
  let armed = false;
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      if (
        armed && request.method === "GET" &&
        browserScenarioPath(oc, url.pathname) ===
          `/session/${background.nativeID}/message`
      ) {
        held.resolve();
        await release.promise;
      }
      return await fetch(
        new Request(oc.url + url.pathname + url.search, request),
      );
    },
  );
  const app = await f.sidecar({
    harness: { url: `http://127.0.0.1:${proxy.addr.port}` },
    requests: { maxpending: 1 },
  });
  const actor = new WsClient(app.url), reader = new WsClient(app.url);
  let transcript: Promise<unknown> | undefined;
  let metadata: Promise<unknown> | undefined;
  const admitted = (after: number) =>
    waitFor(
      () =>
        actor.frames.slice(after).find((frame) =>
          frame.t === "request.accepted"
        ),
      Boolean,
    );
  const askQuestion = async (
    target: typeof asking,
    disposition: "reply" | "reject",
  ) => {
    if (oc instanceof BrowserV2Native) {
      await oc.native.api.session.form.create({
        sessionID: target.nativeID,
        title: "Choose",
        metadata: { kind: "question" },
        fields: [{
          key: "q0",
          type: "string",
          options: [{ label: "Yes", value: "yes" }],
        }],
      });
    } else {
      f.fake.queue({
        tool: {
          name: "question",
          input: {
            questions: [{
              header: "Choose",
              question: "Proceed?",
              options: [{ label: "Yes", description: "Proceed" }],
              multiple: false,
            }],
          },
        },
      });
      // V1 ends the turn on rejection; only an answer consumes a follow-up.
      if (disposition === "reply") f.fake.queue({ chunks: ["Answered."] });
      await oc.prompt(target.id, "Ask the question.");
    }
    const asked = await actor.wait((frame) =>
      frame.t === "content" && frame.sessionID === target.id &&
      frame.event.op === "question.upsert"
    );
    assert(asked.t === "content" && asked.event.op === "question.upsert");
  };
  try {
    await actor.connect(oc.directory, asking.id);
    await reader.connect();
    await actor.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    actor.send({ t: "subscribe", sessionID: asking.id });
    actor.send({ t: "subscribe", sessionID: declining.id });
    actor.send({ t: "subscribe", sessionID: permission.id });
    await askQuestion(asking, "reply");
    armed = true;
    transcript = reader.rpc("session.messages", { sessionID: background.id });
    void transcript.catch(() => {});
    await Promise.race([
      held.promise,
      transcript.then(() => {
        throw new Error("Background completed before the native barrier");
      }),
    ]);
    const bootstrap = await actor.rpc<RpcResult<"inbox.get">>("inbox.get", {});
    assert(bootstrap.inbox);
    const before = actor.frames.length;
    metadata = actor.rpc<RpcResult<"session.get">>("session.get", {
      sessionID: asking.id,
    }).then((selected) => assertEquals(selected.id, asking.id));
    void metadata.catch(() => {});
    await Promise.race([admitted(before), metadata]);
    assertEquals(
      await actor.rpc("storage.reconcile", {
        probes: [{ kind: "session", sessionID: asking.id }],
      }),
      [{ state: "current" }],
    );
    assertEquals(
      await actor.rpc("permission.list", { sessionID: asking.id }),
      [],
    );
    const pending = await actor.rpc<QuestionRequest[]>("question.list", {
      sessionID: asking.id,
    });
    assertEquals(pending.length, 1);
    await actor.rpc("question.reply", {
      requestID: pending[0].id,
      answers: [["Yes"]],
    });
    await actor.wait((frame) =>
      frame.t === "content" && frame.sessionID === asking.id &&
      frame.event.op === "question.remove"
    );
    await askQuestion(declining, "reject");
    const rejected = await actor.rpc<QuestionRequest[]>("question.list", {
      sessionID: declining.id,
    });
    assertEquals(rejected.length, 1);
    await actor.rpc("question.reject", { requestID: rejected[0].id });
    await actor.wait((frame) =>
      frame.t === "content" && frame.sessionID === declining.id &&
      frame.event.op === "question.remove"
    );

    f.fake.queue({
      tool: {
        name: "bash",
        input: { command: "printf allow-under-load", description: "Ask once" },
      },
    }, { chunks: ["Permission applied."] });
    await oc.prompt(permission.id, "Ask for permission.");
    const ask = await actor.wait((frame) =>
      frame.t === "content" && frame.sessionID === permission.id &&
      frame.event.op === "permission.upsert"
    );
    assert(ask.t === "content" && ask.event.op === "permission.upsert");
    await actor.rpc("permission.reply", {
      requestID: ask.event.request.id,
      sessionID: permission.id,
      reply: "once",
    });
    await actor.wait((frame) =>
      frame.t === "content" && frame.sessionID === permission.id &&
      frame.event.op === "permission.remove"
    );

    // V1 questions have only the native question port. V2 also has forms
    // and independently terminable shell jobs.
    if (oc instanceof BrowserV2Native) {
      for (const disposition of ["reply", "cancel"] as const) {
        const title = `Form to ${disposition}`;
        await oc.native.api.session.form.create({
          sessionID: asking.nativeID,
          title,
          fields: [{ type: "string", key: "answer", title: "Answer" }],
        });
        const forms = () =>
          actor.rpc<FormRequest[]>("form.list", { sessionID: asking.id });
        const form = await waitFor(
          async () => (await forms()).find((form) => form.title === title),
          Boolean,
        );
        assert(form);
        await actor.rpc(`form.${disposition}`, {
          requestID: form.id,
          ...(disposition === "reply" ? { answer: { answer: "Yes" } } : {}),
        });
        await waitFor(forms, (rows) => rows.every((row) => row.id !== form.id));
      }

      const location = { directory: oc.directory };
      const native = oc.native;
      const shell = native.nativeApi.session.shell({
        sessionID: declining.nativeID,
        command: "exec sleep 90",
      });
      void shell.catch(() => {});
      const owned = await waitFor(
        async () =>
          (await native.api.shell.list({ location })).data.find((row) =>
            row.metadata.sessionID === declining.nativeID &&
            row.status === "running"
          ),
        Boolean,
      );
      assert(owned);
      try {
        assertEquals(
          await actor.rpc("shell.terminate", {
            sessionID: declining.id,
            shellID: owned.id,
          }),
          { state: "stopped" },
        );
      } finally {
        await oc.interrupt(declining.id).catch(() => {});
        await shell.catch(() => {});
      }
    }

    const stopped = await oc.createSession("Stop under load");
    await waitFor(() => f.fake.active, (n) => n === 0);
    const heldPrompt = f.fake.queueHeld({ chunks: ["Held by the provider"] });
    const stoppedInput = ascendingID("msg");
    try {
      await actor.rpc("session.prompt", {
        sessionID: stopped.id,
        messageID: stoppedInput,
        mode: "normal",
        parts: [{ kind: "text", text: "Hold this response" }],
      });
      await waitFor(() => f.fake.active, (n) => n > 0);
      const recalledInput = ascendingID("msg");
      const recallTarget = {
        sessionID: stopped.id,
        messageID: recalledInput,
      };
      await actor.rpc("session.outbox.enqueue", {
        ...recallTarget,
        mode: "normal",
        delivery: "queue",
        parts: [{ kind: "text", text: "Recall this queued input" }],
      });
      // The enqueue receipt precedes native handoff. Wait for the owner's
      // actual Recall affordance, not an arbitrary time after enqueue.
      await waitFor(
        () =>
          actor.rpc<RpcResult<"session.outbox.status">>(
            "session.outbox.status",
            recallTarget,
          ),
        (row) =>
          row?.item?.recallable === true &&
          (!(oc instanceof BrowserV2Native) || row.state.phase === "accepted"),
      );
      assertEquals(
        await actor.rpc("session.outbox.recall", recallTarget),
        { recalled: true },
      );
      await actor.rpc("session.abort", { sessionID: stopped.id });
    } finally {
      heldPrompt.release();
    }
    const messageID = ascendingID("msg");
    f.fake.queue({ chunks: ["Send admitted."] });
    assertEquals(
      await actor.rpc("session.outbox.enqueue", {
        sessionID: asking.id,
        messageID,
        mode: "normal",
        parts: [{ kind: "text", text: "Send under load." }],
        model: { provider: "fake", model: "scripted" },
      }),
      { messageID, state: { phase: "admitted" } },
    );
    const kinds = [
      "skills",
      "agents",
      "models",
      "commands",
      "project",
    ] satisfies (keyof DirectoryCatalogKinds)[];
    const location = { directory: oc.directory, sessionID: asking.id };
    await actor.rpc("catalogs.watch", location);
    await actor.rpc("catalogs.demand", {
      ...location,
      kinds,
      intent: "consumer",
    });
    for (const kind of kinds) {
      await actor.wait((frame) =>
        frame.t === "catalog.chunk" && frame.kind === kind && frame.last
      );
    }
    assert(!reader.frames.some((frame) => frame.t === "request.result"));
    // V1 withdrawal verifies native history after its interrupt. Prove the
    // request was admitted while body I/O was still held, then let that proof run.
    const withdrawBefore = actor.frames.length;
    const withdrawal = actor.rpc("session.withdraw", {
      sessionID: stopped.id,
      messageID: stoppedInput,
    });
    await Promise.race([admitted(withdrawBefore), withdrawal]);
    assert(!reader.frames.some((frame) => frame.t === "request.result"));
    release.resolve();
    assertEquals(await withdrawal, { state: "started" });
    await metadata;
  } finally {
    release.resolve();
    await transcript?.catch(() => {});
    await Promise.all([actor.close(), reader.close()]);
    await f.stop();
  }
});

test("navigation saturation gate: exact helper destination survives a full read budget", async () => {
  const f = await nativeFixture();
  const { oc } = f;
  const parent = await oc.createSession("Navigation parent");
  const helper = await oc.session<{ id: string }>("/session", {
    method: "POST",
    body: { title: "Navigation helper", parentID: parent.nativeID },
  });
  const background = await oc.createSession("Unrelated transcript");
  const gate = heldNativeLanes(oc);
  const app = await f.sidecar({
    harness: { url: gate.url, ...gate.harness },
    requests: { maxpending: 1 },
  });
  const actor = new WsClient(app.url), reader = new WsClient(app.url);
  let transcript: Promise<unknown> | undefined;
  try {
    await actor.connect(oc.directory, parent.id);
    await reader.connect();
    await actor.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    const task = await actor.rpc<TaskRecord>("tasks.create", {
      directory: oc.directory,
      name: "Navigation task",
      sessions: [parent.id],
    });
    await actor.rpc("sessions.opened", { sessionID: helper.id, opened: true });

    gate.arm("native-digest", background.nativeID);
    transcript = reader.rpc("session.messages", { sessionID: background.id });
    void transcript.catch(() => {});
    await Promise.race([
      waitFor(gate.observe, (state) => state?.pending === true),
      transcript.then(() => {
        throw new Error("Background transcript escaped the native hold");
      }),
    ]);
    await actor.rpc("prefs.get", {});
    assertEquals(gate.observe()?.pending, true);

    const location = { directory: oc.directory, sessionID: parent.id };
    await actor.rpc("catalogs.watch", location);
    await actor.rpc("catalogs.demand", {
      ...location,
      kinds: ["agents"],
      intent: "consumer",
    });
    await actor.wait((frame) =>
      frame.t === "catalog.chunk" && frame.kind === "agents" && frame.last
    );

    const destination = await actor.rpc<TaskDestination | null>(
      "tasks.destination",
      { sessionID: helper.id },
    );
    assert(destination);
    assertEquals(destination.directory, oc.directory);
    assertEquals(destination.hierarchy.membership, {
      kind: "assigned",
      rootID: parent.id,
      taskID: task.id,
      taskDirectory: oc.directory,
    });
    assertEquals(destination.task?.id, task.id);
    const selected = await actor.rpc<RpcResult<"tasks.select">>(
      "tasks.select",
      { id: task.id, preferred: helper.id },
    );
    assertEquals(selected?.task.id, task.id);
    assertEquals(selected?.sessionID, helper.id);
    assertEquals(selected?.destination?.hierarchy, destination.hierarchy);
    assertEquals(
      await actor.rpc<ProjectDefault>("navigation.default", {
        directory: oc.directory,
        preferred: helper.id,
      }),
      { destination: helper.id, remembered: "selected" },
    );
    assert(gate.observe()?.pending);
    assert(!reader.frames.some((frame) => frame.t === "request.result"));
  } finally {
    gate.release();
    await transcript?.catch(() => {});
    await Promise.all([actor.close(), reader.close()]);
    await f.stop();
  }
});

test("a durable user intent is accepted while background admission is full", async () => {
  const db = new OtkDb(await tempDir("action-lane-"), [requestsMigrations], {
    busyms: 5000,
  });
  const durable = new Requests(db);
  const registry = new RpcRegistry({} as Harness, db);
  const held = Promise.withResolvers<string>();
  const complete = Promise.withResolvers<void>();
  registry.register("probe.read", {
    params: (p) => String(p.value),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: () => held.promise,
  });
  registry.register("probe.native", {
    params: (p) => String(p.value),
    execution: {
      kind: "native",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "complete", result: null }),
    },
    handler: async (ctx) => {
      await ctx.execution?.beforeEffect();
      complete.resolve();
      return null;
    },
  });
  const coordinator = new RequestCoordinator({
    registry,
    receipts: new StorageRequests(durable),
    policy: { ...policy, maxpending: 1, inputbytes: 32 },
  });
  await coordinator.start();
  const events: RequestEvent[] = [], to = recipient(events);
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  try {
    await coordinator.accept("u", {
      t: "request",
      ref,
      method: "probe.read",
      params: { value: "1234567890" },
    }, to);
    await waitFor(() => events[0], Boolean);
    assertEquals(events[0].t, "request.accepted");
    const action = { ...ref, key: crypto.randomUUID() };
    await coordinator.accept("u", {
      t: "request",
      ref: action,
      method: "probe.native",
      params: { value: "answer" },
    }, to);
    assert(
      events.some((event) =>
        event.t === "request.accepted" && event.ref.key === action.key
      ),
    );
    assert(
      durable.get({
        principal: "u",
        client_id: action.clientID,
        intent_key: action.key,
      }),
    );
    await complete.promise;
  } finally {
    held.resolve("done");
    await coordinator.stop();
    db.close();
  }
});

test("fenced native ambiguity survives disconnect and coordinator restart without redispatch", async () => {
  const root = await tempDir("request-recovery-");
  let calls = 0;
  const db = new OtkDb(root, [requestsMigrations], { busyms: 5000 }),
    receipts = new Requests(db);
  const registry = new RpcRegistry({} as Harness, db);
  registry.register("probe.native", {
    params: (p) => ({ value: String(p.value) }),
    execution: {
      kind: "native",
      scope: () => ({ sessionID: "tstv1-session" }),
      receipt: () => undefined,
      recover: () =>
        Promise.resolve({
          state: "pending",
          progress: { phase: "reconciling", code: "checking-outcome" },
        }),
    },
    handler: async (ctx) => {
      await ctx.execution!.beforeEffect();
      calls++;
      throw new OperationFailure(
        "unknown",
        "native.unknown",
        new Error("private cause"),
      );
    },
  });
  let coordinator = new RequestCoordinator({ registry, receipts, policy });
  await coordinator.start();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  const events: RequestEvent[] = [], consumer = recipient(events);
  try {
    await coordinator.accept("user", {
      t: "request",
      ref,
      method: "probe.native",
      params: { value: "secret prompt" },
    }, consumer);
    await coordinator.idle();
    assertEquals(calls, 1);
    assertEquals(events.at(-1)?.t, "request.progress");
    assertEquals(
      receipts.get({
        principal: "user",
        client_id: ref.clientID,
        intent_key: ref.key,
      })?.state,
      "reconciling",
    );
    coordinator.detach(consumer);
    await coordinator.stop();
    coordinator = new RequestCoordinator({ registry, receipts, policy });
    await coordinator.start();
    await coordinator.idle();
    await coordinator.accept("user", {
      t: "request",
      ref: { ...ref, id: crypto.randomUUID() },
      method: "probe.native",
      params: { value: "secret prompt" },
    }, consumer);
    await coordinator.idle();
    assertEquals(calls, 1);
    assertEquals(events.some((event) => event.t === "request.result"), false);
    assertEquals(
      JSON.stringify(receipts.inFlight(undefined, 8)).includes("secret prompt"),
      false,
    );
  } finally {
    await coordinator.stop();
    db.close();
  }
});

test("read cancellation is recipient-owned, liveness is nonterminal and success can reload volatile data", async () => {
  const db = new OtkDb(await tempDir("request-read-"), [requestsMigrations], {
    busyms: 5000,
  });
  const receipts = new Requests(db),
    registry = new RpcRegistry({} as Harness, db);
  let calls = 0, aborted = false;
  let held = Promise.withResolvers<string>();
  registry.register("probe.read", {
    params: (p) => ({ value: String(p.value) }),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: (ctx) => {
      calls++;
      ctx.execution!.signal.addEventListener("abort", () => {
        aborted = true;
        held.reject(ctx.execution!.signal.reason);
      }, { once: true });
      return held.promise;
    },
  });
  const coordinator = new RequestCoordinator({ registry, receipts, policy });
  await coordinator.start();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  const firstEvents: RequestEvent[] = [],
    secondEvents: RequestEvent[] = [],
    first = recipient(firstEvents),
    second = recipient(secondEvents);
  try {
    await coordinator.accept("u", {
      t: "request",
      ref,
      method: "probe.read",
      params: { value: "one" },
    }, first);
    await coordinator.accept("u", {
      t: "request.resume",
      items: [{ ref, after: 0 }],
    }, second);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assertEquals(
      firstEvents.some((event) => event.t === "request.result"),
      false,
    );
    await coordinator.accept("u", { t: "request.release", refs: [ref] }, first);
    assertEquals(aborted, false);
    held.resolve("current data");
    await coordinator.idle();
    assertEquals(secondEvents.at(-1)?.t, "request.result");
    const record = receipts.get({
      principal: "u",
      client_id: ref.clientID,
      intent_key: ref.key,
    })!;
    await coordinator.accept("u", {
      t: "request.received",
      refs: [{ ref, seq: record.seq }],
    }, second);
    held = Promise.withResolvers<string>();
    held.resolve("new current data");
    await coordinator.accept("u", {
      t: "request",
      ref: { ...ref, id: crypto.randomUUID() },
      method: "probe.read",
      params: { value: "one" },
    }, second);
    await coordinator.idle();
    assertEquals(calls, 2);
    const final = secondEvents.at(-1);
    assertEquals(
      final?.t === "request.result" && final.outcome.ok
        ? final.outcome.result
        : undefined,
      "new current data",
    );
    assertEquals(receipts.get(record)?.seq, record.seq);
  } finally {
    await coordinator.stop();
    db.close();
  }
});

test("a lost admission asks for the same payload while expired unknown intents cannot execute", async () => {
  const db = new OtkDb(await tempDir("request-admission-"), [
    requestsMigrations,
  ], { busyms: 5000 });
  const receipts = new Requests(db),
    registry = new RpcRegistry({} as Harness, db);
  const coordinator = new RequestCoordinator({ registry, receipts, policy });
  await coordinator.start();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  const events: RequestEvent[] = [], consumer = recipient(events);
  try {
    await coordinator.accept("u", {
      t: "request.resume",
      items: [{ ref, after: 0 }],
    }, consumer);
    const event = events.at(-1);
    assertEquals(
      event?.t === "request.rejected" ? event.error.code : undefined,
      "request.input-required",
    );
    await coordinator.accept("u", {
      t: "request.resume",
      items: [{ ref: { ...ref, window: crypto.randomUUID() }, after: 0 }],
    }, consumer);
    const expired = events.at(-1);
    assertEquals(
      expired?.t === "request.rejected" ? expired.error.code : undefined,
      "request.expired",
    );
  } finally {
    await coordinator.stop();
    db.close();
  }
});

test("two SQLite-backed coordinators cannot dispatch one native intent twice or turn contention into failure", async () => {
  const root = await tempDir("request-contender-");
  const firstDb = new OtkDb(root, [requestsMigrations], { busyms: 5000 }),
    secondDb = new OtkDb(root, [requestsMigrations], { busyms: 5000 });
  let calls = 0;
  const make = (db: OtkDb) => {
    const registry = new RpcRegistry({} as Harness, db);
    registry.register("probe.native", {
      params: (p) => ({ value: String(p.value) }),
      execution: {
        kind: "native",
        scope: () => ({ sessionID: "tstv1-session" }),
        receipt: () => undefined,
        recover: () =>
          Promise.resolve({
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          }),
      },
      handler: async (ctx) => {
        await ctx.execution!.beforeEffect();
        calls++;
        return null;
      },
    });
    return new RequestCoordinator({
      registry,
      receipts: new Requests(db),
      policy,
    });
  };
  const first = make(firstDb), second = make(secondDb);
  await first.start();
  await second.start();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: first.window().id,
  };
  const events: RequestEvent[] = [], consumer = recipient(events);
  try {
    await Promise.all([
      first.accept("u", {
        t: "request",
        ref,
        method: "probe.native",
        params: { value: "same" },
      }, consumer),
      second.accept("u", {
        t: "request",
        ref: { ...ref, id: crypto.randomUUID() },
        method: "probe.native",
        params: { value: "same" },
      }, consumer),
    ]);
    await Promise.all([first.idle(), second.idle()]);
    assertEquals(calls, 1);
    assertEquals(
      events.some((event) => event.t === "request.result" && !event.outcome.ok),
      false,
    );
  } finally {
    await Promise.all([first.stop(), second.stop()]);
    firstDb.close();
    secondDb.close();
  }
});

test("read readiness yields existing interactive pressure and last release cancels only its owned read", async () => {
  const db = new OtkDb(await tempDir("request-pressure-"), [
    requestsMigrations,
  ], { busyms: 5000 });
  const active = new Set<string>();
  const registry = new RpcRegistry({} as Harness, db, (owner, running) => {
    if (running) active.add(owner);
    else active.delete(owner);
  });
  let calls = 0, aborted = false;
  const held = Promise.withResolvers<string>();
  registry.register("probe.read", {
    params: (p) => ({ value: String(p.value) }),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: (ctx, { value }) => {
      calls++;
      if (value === "second") return "second completed";
      ctx.execution!.signal.addEventListener("abort", () => {
        aborted = true;
        held.reject(ctx.execution!.signal.reason);
      }, { once: true });
      return ctx.execution!.wait!(held.promise);
    },
  });
  const coordinator = new RequestCoordinator({
    registry,
    receipts: new Requests(db),
    policy: { ...policy, maxpending: 1 },
  });
  await coordinator.start();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  const events: RequestEvent[] = [], consumer = recipient(events);
  try {
    await coordinator.accept("u", {
      t: "request",
      ref,
      method: "probe.read",
      params: { value: "first" },
    }, consumer);
    while (!calls) await new Promise((resolve) => setTimeout(resolve, 1));
    assertEquals(active.size, 0);
    const next = { ...ref, key: crypto.randomUUID() };
    await coordinator.accept("u", {
      t: "request",
      ref: next,
      method: "probe.read",
      params: { value: "second" },
    }, consumer);
    assertEquals(
      events.filter((event) => event.ref.key === next.key),
      [],
    );
    assertEquals(calls, 1);
    await coordinator.accept("u", {
      t: "request.release",
      refs: [{ ...ref, key: crypto.randomUUID() }],
    }, consumer);
    assertEquals(aborted, false);
    await coordinator.accept(
      "u",
      { t: "request.release", refs: [ref] },
      consumer,
    );
    await coordinator.idle();
    assertEquals(aborted, true);
    assertEquals(active.size, 0);
    assertEquals(calls, 2);
    assert(events.some((event) =>
      event.ref.key === next.key &&
      event.t === "request.result" && event.outcome.ok
    ));
  } finally {
    held.resolve("cleanup");
    await coordinator.stop();
    db.close();
  }
});

test("Inbox and visible session list settle beside queued deduplicated background reads", async () => {
  const db = new OtkDb(await tempDir("request-keyed-"), [requestsMigrations], {
    busyms: 5000,
  });
  const registry = new RpcRegistry({} as Harness, db);
  const read = {
    kind: "read" as const,
    scope: () => ({}),
    receipt: () => undefined,
    recover: () => Promise.resolve({ state: "reload" as const }),
  };
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const background: string[] = [];
  registry.register("probe.read", {
    params: (p) => ({ value: String(p.value) }),
    execution: read,
    handler: async (_ctx, { value }) => {
      background.push(value);
      if (value === "held") {
        entered.resolve();
        await release.promise;
      }
      return value;
    },
  });
  const controls: string[] = [];
  registry.register("inbox.get", {
    params: () => ({}),
    execution: read,
    handler: () => {
      controls.push("inbox.get");
      return {
        generation: "test",
        revision: 1,
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
        },
      };
    },
  });
  registry.register("sessions.list", {
    params: () => ({}),
    execution: read,
    handler: () => {
      controls.push("sessions.list");
      return {
        items: [],
        older: null,
        load: {
          id: "test",
          generation: "test",
          revision: 1,
          state: "complete",
          scope: { kind: "project-sessions", directory: "/fixture" },
          boundary: { kind: "page", limit: 20 },
        },
      };
    },
  });
  const coordinator = new RequestCoordinator({
    registry,
    receipts: new Requests(db),
    policy: { ...policy, maxpending: 1 },
  });
  const events: RequestEvent[] = [], consumer = recipient(events);
  const scopeEdges: string[] = [];
  const scopeReads: Promise<string>[] = [];
  await coordinator.start();
  const clientID = crypto.randomUUID();
  const request = (method: string, params: unknown) => {
    const key = crypto.randomUUID();
    return {
      key,
      submitted: coordinator.accept("u", {
        t: "request",
        ref: {
          id: crypto.randomUUID(),
          key,
          clientID,
          window: coordinator.window().id,
        },
        method,
        params,
      }, consumer),
    };
  };
  try {
    const held = request("probe.read", { value: "held" });
    await held.submitted;
    await waitFor(() => background.length, (count) => count === 1);
    await entered.promise;
    const queued = [
      request("probe.read", { value: "queued" }),
      request("probe.read", { value: "queued" }),
    ];
    await Promise.all(queued.map(({ submitted }) => submitted));
    for (const key of ["projectTasks:/fixture", "taskSessions:current"]) {
      const result = coordinator.scheduleBackground(
        consumer.lease,
        "fixture.scope",
        key,
        (signal) => {
          signal.throwIfAborted();
          scopeEdges.push(key);
          return Promise.resolve(key);
        },
      );
      scopeReads.push(result);
      void result.catch(() => {});
    }
    const interactive = [
      request("inbox.get", {}),
      request("sessions.list", {}),
    ];
    await Promise.all(interactive.map(({ submitted }) => submitted));
    await waitFor(() =>
      events.filter((event) =>
        event.t === "request.result" &&
        interactive.some(({ key }) => event.ref.key === key)
      ).length, (count) => count === 2);
    assertEquals(new Set(controls), new Set(["inbox.get", "sessions.list"]));
    assertEquals(background, ["held"]);
    assertEquals(scopeEdges, []);
    assertEquals(
      events.filter((event) => queued.some(({ key }) => event.ref.key === key)),
      [],
    );
    release.resolve();
    assertEquals(await Promise.all(scopeReads), [
      "projectTasks:/fixture",
      "taskSessions:current",
    ]);
    assertEquals(scopeEdges, ["projectTasks:/fixture", "taskSessions:current"]);
    await coordinator.idle();
    assertEquals(background, ["held", "queued"]);
    assertEquals(events.filter((event) => event.t === "request.rejected"), []);
    for (const { key } of [held, ...queued, ...interactive]) {
      const own = events.filter((event) => event.ref.key === key);
      assertEquals(
        own.filter((event) => event.t === "request.accepted").length,
        1,
      );
      assertEquals(
        own.flatMap((event) =>
          event.t === "request.result" ? [event.outcome.ok] : []
        ),
        [true],
      );
    }
  } finally {
    release.resolve();
    await coordinator.stop();
    await Promise.allSettled(scopeReads);
    db.close();
  }
});

test("resume retries an unavailable read and rechecks a native outcome without redispatch", async () => {
  const db = new OtkDb(await tempDir("request-resume-"), [requestsMigrations], {
      busyms: 5000,
    }),
    registry = new RpcRegistry({} as Harness, db);
  let reads = 0, effects = 0, confirmed = false;
  registry.register("probe.read", {
    params: (p) => ({ value: String(p.value) }),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: () => {
      if (++reads === 1) {
        throw new OperationFailure(
          "unavailable",
          "native.unavailable",
          new Error("link unavailable"),
        );
      }
      return "recovered read";
    },
  });
  registry.register("probe.native", {
    params: (p) => ({ value: String(p.value) }),
    execution: {
      kind: "native",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () =>
        Promise.resolve(
          confirmed ? { state: "complete", result: null } : {
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          },
        ),
    },
    handler: async (ctx) => {
      await ctx.execution!.beforeEffect();
      effects++;
      throw new OperationFailure(
        "unknown",
        "native.unknown",
        new Error("lost response"),
      );
    },
  });
  const coordinator = new RequestCoordinator({
    registry,
    receipts: new Requests(db),
    policy,
  });
  await coordinator.start();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  const nativeRef = { ...ref, key: crypto.randomUUID() };
  const events: RequestEvent[] = [], consumer = recipient(events);
  try {
    await coordinator.accept("u", {
      t: "request",
      ref,
      method: "probe.read",
      params: { value: "same" },
    }, consumer);
    await coordinator.idle();
    await coordinator.accept("u", {
      t: "request.resume",
      items: [{ ref, after: 0 }],
    }, consumer);
    await coordinator.idle();
    assertEquals(reads, 2);
    const readResult = events.at(-1);
    assertEquals(
      readResult?.t === "request.result" && readResult.outcome.ok
        ? readResult.outcome.result
        : undefined,
      "recovered read",
    );
    await coordinator.accept("u", {
      t: "request",
      ref: nativeRef,
      method: "probe.native",
      params: { value: "same" },
    }, consumer);
    await coordinator.idle();
    confirmed = true;
    await coordinator.accept("u", {
      t: "request.resume",
      items: [{ ref: nativeRef, after: 0 }],
    }, consumer);
    await coordinator.idle();
    assertEquals(effects, 1);
    assertEquals(events.at(-1)?.t, "request.result");
  } finally {
    await coordinator.stop();
    db.close();
  }
});

test("actual task creation stays pending for forty seconds through same-intent retry and transport replacement", async () => {
  const root = await tempDir("task-request-wallclock-");
  const db = new OtkDb(root, [
    requestsMigrations,
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const entered = Promise.withResolvers<void>(),
    validation = Promise.withResolvers<void>();
  let lookups = 0;
  const harness = {
    core: {
      identities: async (ids: readonly string[]) => {
        lookups++;
        entered.resolve();
        await validation.promise;
        return ids.map((id) => ({ id, directory: "/p" }));
      },
    },
    capabilities: {},
  } as unknown as Harness;
  const tasks = new Tasks(db),
    receipts = new Requests(db),
    active = new Set<string>();
  const registry = new RpcRegistry(harness, db, (owner, running) => {
    if (running) active.add(owner);
    else active.delete(owner);
  });
  const inbox = new InboxFeature(
    {
      projects: new Projects(db),
      tasks,
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    },
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
  );
  inbox.register(registry);
  const coordinator = new RequestCoordinator({
    registry,
    receipts,
    policy: cfg().requests,
  });
  await coordinator.start();
  const deliveries: Promise<void>[] = [],
    events: { elapsed: number; event: RequestEvent }[] = [];
  const started = performance.now();
  let recipient = {
    send: (event: RequestEvent) => {
      events.push({ elapsed: performance.now() - started, event });
      tracker.receive(event);
    },
    lease: { id: "first", signal: new AbortController().signal, defer() {} },
  };
  const tracker = new RequestTracker({
    send: (frame) => {
      deliveries.push(coordinator.accept("local", frame, recipient));
    },
  });
  tracker.connect(coordinator.window(), cfg().requests.resumebatch);
  const rpc = new Rpc(() => {
    throw new Error("Legacy transport must not execute");
  }, tracker);
  const operation = rpc.start("tasks.create", {
    directory: "/p",
    name: "perf",
    sessions: ["tstv1-session"],
  }, { owner: "project:/p" });
  const observations: {
    elapsed: number;
    phase: string;
    connection: string;
    tasks: number;
  }[] = [];
  const inspect = () => {
    observations.push({
      elapsed: performance.now() - started,
      phase: operation.state.phase,
      connection: operation.state.connection,
      tasks: tasks.list().length,
    });
    assert(
      !["failed", "succeeded", "released"].includes(operation.state.phase),
    );
    assertEquals(operation.state.error, undefined);
    assertEquals(tasks.list(), []);
    assertEquals(
      active.size,
      0,
      "Authoritative validation must yield interactive pressure",
    );
  };
  try {
    await entered.promise;
    await new Promise((resolve) => setTimeout(resolve, 16000));
    inspect();
    const identity = { ...operation.state.ref };
    assertEquals(
      rpc.start("tasks.create", {
        directory: "/p",
        name: "perf",
        sessions: ["tstv1-session"],
      }, { intent: identity }),
      operation,
    );
    operation.retry();
    coordinator.detach(recipient);
    tracker.disconnect();
    inspect();
    recipient = { ...recipient, lease: { ...recipient.lease, id: "second" } };
    tracker.connect(coordinator.window(), cfg().requests.resumebatch);
    await Promise.all(deliveries);
    await new Promise((resolve) => setTimeout(resolve, 15000));
    inspect();
    assertEquals(operation.state.ref.key, identity.key);
    await new Promise((resolve) => setTimeout(resolve, 9000));
    validation.resolve();
    await coordinator.idle();
    const task = await operation.result;
    assertEquals(operation.state.phase, "succeeded");
    assertEquals(tasks.list(), [task]);
    assertEquals(task.name, "perf");
    assertEquals(lookups, 1);
    assertEquals(
      events.some(({ event }) =>
        event.t === "request.result" && !event.outcome.ok
      ),
      false,
    );
    await Deno.writeTextFile(
      `${root}/proof.json`,
      JSON.stringify({ observations, events, task, lookups }, null, 2),
    );
  } finally {
    validation.resolve();
    tracker.stop();
    await coordinator.stop();
    inbox.close();
    db.close();
  }
});
