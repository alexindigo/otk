// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "@std/assert";
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  CheckResult,
  MessageFact,
  ReaderReadInput,
  ReportPort,
  SessionFact,
  SessionID,
} from "@otk/contract";
import {
  type Harness,
  HarnessError,
  type HarnessSink,
  isSessionNotFound,
} from "@otk/harness";
import {
  type ContentOp,
  derivedValue,
  knownDerived,
  type Message,
  type MessagePage,
  type OperationContext,
  OperationFailure,
  reduceMessage,
} from "@otk/protocol";
import type { ReaderReadResult } from "../../../../core/digest/reader-generations.ts";
import { decideDelivery } from "../../../../core/features/prompt-ledger/scheduler.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import {
  type ContractHostOptions,
  createReaderHistoryGate,
  desiredLiveDemandFor,
  hostContractAdapter,
  planHostDemandSync,
} from "../../../../core/reports/host.ts";
import { heldOperation } from "../../../../core/held-transcript-input.ts";
import { usageReadFacts } from "../../../../core/reports/hosted-reads.ts";
import { declaredMembers } from "../../../../core/reports/legacy-capabilities.ts";
import { reportedReads } from "../../../../core/reports/reads.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

const id = "tstv1-a" as SessionID;
const child = "tstv1-b" as SessionID;
const workspace = { kind: "directory", path: "/work" };
const session = {
  id,
  workspace,
  title: "Example",
  created: 1,
  updated: 2,
  selection: { agent: "assistant", variant: undefined },
};
const environment = { id: "place", epoch: 1, facets: {} };
const settings = { option: true };

Deno.test("host forwards optional agent tool hosting and closes its handles on detach", async () => {
  let attached: import("@otk/contract").ToolHostAttachmentInput | undefined;
  const updates: unknown[] = [];
  let closes = 0;
  const f = fixture(undefined, true, environment, {
    "tools.host": {
      attach(input) {
        attached = input;
        return {
          update(next) {
            updates.push(next);
          },
          close() {
            closes++;
          },
        };
      },
    },
  });
  assertEquals(fixture().harness.core.toolHost, undefined);
  await f.harness.core.start(f.sink);
  let context: unknown, signal: AbortSignal | undefined;
  const host = f.harness.core.toolHost!;
  const handle = host.attach({
    directory: "/work",
    serverName: "otk-example",
    serverVersion: "1",
    tools: [],
    call(_name, _args, value, active) {
      context = value;
      signal = active;
      return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
    },
  });
  assert(attached);
  await attached.call(
    "echo",
    {},
    { sessionID: id, directory: "/work" },
    new AbortController().signal,
  );
  assertEquals(context, { sessionID: id, directory: "/work" });
  assertEquals(signal?.aborted, false);
  handle.update({ tools: [] });
  assertEquals(updates.length, 1);
  await f.harness.core.stop();
  assertEquals(closes, 1);
  assertEquals(signal?.aborted, true);
  handle.close();
  handle.update({ tools: [] });
  assertEquals(closes, 1);
  assertEquals(updates.length, 1);
});

Deno.test("tool host identity follows placement lifetime, not connection notifications", async () => {
  let place = environment;
  const handles: {
    input: import("@otk/contract").ToolHostAttachmentInput;
    closed: number;
  }[] = [];
  const signals: AbortSignal[] = [];
  const f = fixture(undefined, true, () => place, {
    "tools.host": {
      attach(input) {
        const row = { input, closed: 0 };
        handles.push(row);
        return {
          update() {},
          close() {
            row.closed++;
          },
        };
      },
    },
  });
  await f.harness.core.start(f.sink);
  try {
    const host = f.harness.core.toolHost!;
    const input: Parameters<typeof host.attach>[0] = {
      directory: "/work",
      serverName: "otk-example",
      serverVersion: "1",
      tools: [],
      call(_name, _args, _context, signal) {
        signals.push(signal);
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
      },
    };
    const handle = host.attach(input);
    await handles[0].input.call(
      "echo",
      {},
      { sessionID: id, directory: "/work" },
      new AbortController().signal,
    );
    f.reporter.status({ state: "reconnecting" });
    f.reporter.status({ state: "connected" });
    await f.harness.placeChanged();
    assert(f.harness.core.toolHost === host);
    assertEquals(handles[0].closed, 0);
    assertEquals(signals[0].aborted, false);

    place = { ...environment, epoch: environment.epoch + 1 };
    const changing = f.harness.placeChanged();
    assertEquals(f.harness.core.toolHost, undefined);
    assertEquals(handles[0].closed, 1);
    assertEquals(signals[0].aborted, true);
    await changing;
    const next = f.harness.core.toolHost;
    assert(next && next !== host);
    assertThrows(() => host.attach(input), DOMException);
    next.attach(input);
    await handles[1].input.call(
      "echo",
      {},
      { sessionID: id, directory: "/work" },
      new AbortController().signal,
    );
    assertEquals(signals[1].aborted, false);
    handle.close();
    assertEquals(handles[0].closed, 1);
    await f.harness.core.stop();
    assertEquals(f.harness.core.toolHost, undefined);
    assertEquals(handles[1].closed, 1);
    assertEquals(signals[1].aborted, true);
  } finally {
    await f.harness.core.stop();
  }
});

function fixture(
  check?: CheckResult,
  includeCapabilities = true,
  place = environment as
    | typeof environment
    | (() => typeof environment | undefined),
  extra?: AdapterCapabilities,
  beforeMessages?: () => Promise<void>,
  listBodies?: Adapter["messages"]["list"],
  reads?: {
    session?: Adapter["sessions"]["get"];
    message?: Adapter["messages"]["get"];
    scalars?: Adapter["messages"]["scalars"];
  },
  reader?: Parameters<typeof hostContractAdapter>[0]["reader"],
  digest?: ContractHostOptions["digest"],
  startDigest?: ContractHostOptions["startDigest"],
) {
  const calls: unknown[][] = [];
  const publication = new TranscriptPublication({
    replayops: 30,
    replaybytes: 30000,
  });
  const sink: HarnessSink = {
    retainedSessions: [id],
    connection(state, problem) {
      calls.push(
        problem ? ["connection", state, problem] : ["connection", state],
      );
    },
    error(error) {
      calls.push(["error", error]);
    },
    indexReset(items) {
      calls.push(["reset", items]);
    },
    indexUpsert(item) {
      calls.push(["upsert", item]);
    },
    indexRemove(value) {
      calls.push(["remove", value]);
    },
    content(value, op, clock) {
      calls.push(["content", value, op, clock]);
    },
    bootstrapComplete() {
      calls.push(["ready"]);
    },
    invalidate(value) {
      calls.push(["invalidate", value]);
    },
  };
  let stream: string;
  let reporter: ReportPort;
  function declare(names: readonly string[]) {
    reporter.status({ capabilities: names });
  }
  function readerSetupChanged() {
    reporter.status({ readerSetupChanged: true });
  }
  let sent: "accepted" | "busy" | "future" | "auth" = "accepted";
  function setSend(value: typeof sent) {
    sent = value;
  }
  function adapter(report: ReportPort): Adapter {
    reporter = report;
    return {
      start(input) {
        calls.push(["start", input]);
        ({ stream } = report.open({}));
        report.status({ state: "connected", runtimeVersion: "42" });
        return Promise.resolve({});
      },
      stop(input) {
        calls.push(["stop", input]);
        report.close({ stream });
        return Promise.resolve({});
      },
      retire() {
        return Promise.resolve({});
      },
      sessions: {
        identities(input, call) {
          calls.push(["identities", input, call.signal]);
          return Promise.resolve({
            items: [{ id, workspace }, { id: child, parentID: id }],
          });
        },
        get(input, call) {
          calls.push(["get", input]);
          return reads?.session?.(input, call) ?? Promise.resolve({ session });
        },
        list(input) {
          calls.push(["list", input]);
          return Promise.resolve({
            items: [session, { ...session, id: child, parentID: id }],
            cursor: "next",
          });
        },
        children(input) {
          calls.push(["children", input]);
          return Promise.resolve({
            items: [{ ...session, id: child, parentID: id }],
          });
        },
      },
      messages: {
        get: reads?.message,
        scalars: reads?.scalars,
        async list(input, call) {
          calls.push(["messages", input]);
          if (beforeMessages) await beforeMessages();
          if (listBodies) return await listBodies(input, call);
          report.transcript({
            stream,
            session: id,
            upsert: {
              messages: [{
                id: "event",
                role: "user",
                time: { created: 4 },
                parts: [],
              }],
            },
          });
          return {
            items: [{
              id: "history",
              role: "user",
              time: { created: 1 },
              parts: [{ id: "p", kind: "text", text: "raw" }],
            }],
            older: "back",
          };
        },
      },
      capabilities: includeCapabilities
        ? {
          "sessions.create": {
            create(input) {
              calls.push(["create", input]);
              return Promise.resolve({ session });
            },
          },
          "sessions.live": {
            hold(input) {
              calls.push(["hold", input]);
              return Promise.resolve({});
            },
            release(input) {
              calls.push(["release", input]);
              return Promise.resolve({});
            },
          },
          prompt: {
            async send(input, call) {
              calls.push(["send", input, call.signal]);
              if (sent === "auth") {
                throw {
                  outcome: "rejected",
                  code: "provider-auth",
                  text: "Sign in first",
                };
              }
              if (sent === "busy") {
                return {
                  correlation: input.correlation,
                  state: "blocked",
                  blocker: "native-busy",
                };
              }
              if (sent === "future") {
                return {
                  correlation: input.correlation,
                  state: "future",
                };
              }
              if (call.operation) {
                await call.operation.beforeEffect();
                call.operation.progress({ text: "arbitrary" });
                const result = await call.operation.wait({
                  until: Promise.resolve("yielded"),
                });
                await call.operation.checkpoint({
                  kind: "vendor.step",
                  data: { result },
                });
                calls.push(["intent", call.operation.intent]);
              }
              return {
                correlation: input.correlation,
                state: "accepted",
                message: "native",
              };
            },
            abort(input) {
              calls.push(["abort", input]);
              return Promise.resolve({});
            },
          },
          permissions: {
            list(input) {
              calls.push(["permissions", input]);
              return Promise.resolve({
                items: [{
                  id: "request",
                  kind: "permission",
                  options: [{
                    id: "option",
                    label: "Choice",
                    kind: "example.choice",
                  }],
                }],
              });
            },
            reply(input) {
              calls.push(["reply", input]);
              return Promise.resolve({});
            },
          },
          "catalogs.session": {
            models(input) {
              calls.push(["models", input]);
              return Promise.resolve({
                items: [{
                  ref: { model: "m", provider: "p" },
                  name: "Model",
                  providerName: "Provider",
                  status: "beta",
                }],
                defaults: [{ model: { model: "m", provider: "p" } }],
              });
            },
            agents(input, call) {
              calls.push(["agents", input, call.signal]);
              return Promise.resolve({
                items: [{
                  id: "assistant",
                  name: "Agent",
                  model: { model: "m" },
                }],
              });
            },
          },
          ...extra,
        }
        : undefined,
    };
  }
  const harness = hostContractAdapter({
    adapter,
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
      reader: reader && "test-reader",
      check: check && function checkDependencies(input) {
        calls.push(["check", input]);
        return Promise.resolve(check);
      },
    },
    environment: place,
    settings,
    sink,
    publication,
    reader,
    digest,
    startDigest,
    bridgeDeps: {
      recoveryPolicy: reads?.message
        ? { recoveryconcurrency: 1, recoverypending: 4 }
        : undefined,
      now: function now() {
        return 10;
      },
      diagnostic: function diagnostic(value) {
        calls.push(["diagnostic", value]);
      },
    },
  });
  function liveStream() {
    return stream;
  }
  return {
    harness,
    calls,
    sink,
    setSend,
    publication,
    declare,
    liveStream,
    readerSetupChanged,
    get reporter() {
      return reporter;
    },
  };
}

for (const hasDigest of [false, true]) {
  Deno.test(`hosted digest state follows digest ownership on hydrate, reports and resets (${hasDigest})`, async () => {
    const digest = hasDigest
      ? { scope() {}, release() {}, hydrate: () => Promise.resolve() }
      : undefined;
    let retained: readonly SessionID[] = [];
    const restored: (readonly SessionID[])[] = [];
    const f = fixture(
      undefined,
      true,
      environment,
      {
        "sessions.live": {
          outcomes({ ids }) {
            restored.push(ids);
            return Promise.resolve({ items: [] });
          },
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      digest,
    );
    const index = new IndexStore();
    const state = hasDigest ? "digesting" : "unavailable";
    const revision = hasDigest ? 0 : 1;
    const initial = { state, revision, turns: {} };
    try {
      await f.harness.core.start({
        ...f.sink,
        index,
        get retainedSessions() {
          return retained;
        },
        indexUpsert: (entry) => index.upsert(entry),
        indexReset: (entries) => index.resetMetadata(entries),
      });
      if (!hasDigest) {
        await f.harness.core.hydrate!([id]);
        assertEquals(index.get(id)?.digest, initial);
      }
      const stream = f.liveStream();
      f.reporter.sessions({ stream, upsert: [session] });
      assertEquals(index.get(id)?.digest, initial);
      f.reporter.sessions({
        stream,
        upsert: [{ ...session, id: child, parentID: id }],
        complete: {
          scope: { workspace },
          authority: "current",
          ids: [id, child],
        },
      });
      assertEquals(index.get(child)?.digest, initial);
      const settled = { state: "ready" as const, revision: 2 };
      index.applyDigest({
        id,
        revision: settled.revision,
        summary: settled,
        turns: { upsert: {}, remove: [] },
        deleted: null,
      });
      f.reporter.sessions({ stream, upsert: [{ ...session, updated: 3 }] });
      assertEquals(index.get(id)?.digest, { ...settled, turns: {} });
      f.declare(["sessions.live.outcomes"]);
      retained = [id];
      f.reporter.sessions({ stream, bootstrapped: true });
      assertEquals(restored, [[id]]);
    } finally {
      await f.harness.core.stop();
    }
  });
}

for (const snapshot of [true, false]) {
  Deno.test(`Hosted V2 stale completed page cannot retire a newer retry or restore its finish marker (snapshot: ${snapshot})`, async function hostedStaleCompletion() {
    const old: MessageFact = {
      id: "msg_retry_snapshot",
      role: "assistant",
      time: { created: 1, completed: 2 },
      terminal: true,
      runStatus: { turnID: "prompt", state: "done", at: 2, attempt: 1 },
      replyTo: "prompt",
      parts: [{ id: "finish", kind: "step", phase: "finish" }],
    };
    const { harness, sink, calls, reporter, liveStream } = fixture(
      undefined,
      true,
      environment,
      undefined,
      undefined,
      function listBodies() {
        return Promise.resolve({ items: [old] });
      },
    );
    const { core } = harness;
    await core.start(sink);
    try {
      const stream = liveStream();
      const scope = { stream, session: id };
      core.subscriptions(id, 1);
      reporter.transcript(
        snapshot
          ? { ...scope, snapshot: { messages: [old] } }
          : { ...scope, upsert: { messages: [old] } },
      );
      reporter.sessions({
        stream,
        activity: [{
          session: id,
          reply: old.id,
          state: "ended",
          outcome: "error",
          attempt: 1,
          cause: "old attempt",
        }],
      });
      const first = await core.listMessages(id, {});
      assertEquals(
        first.items[0].parts.map(function part({ id }) {
          return id;
        }),
        ["finish"],
      );
      reporter.sessions({
        stream,
        activity: [{
          session: id,
          reply: old.id,
          state: "busy",
          attempt: 2,
          at: 3,
        }],
      });
      const beforeLateEnd = calls.length;
      reporter.sessions({
        stream,
        activity: [undefined, 1].map(function staleEnd(attempt) {
          return {
            session: id,
            reply: old.id,
            state: "ended",
            outcome: "error",
            attempt,
            cause: "old attempt",
          };
        }),
      });
      assertEquals(calls.length, beforeLateEnd);
      reporter.transcript({
        ...scope,
        upsert: {
          parts: [{ message: old.id, part: { id: "body", kind: "text" } }],
        },
        append: [{
          message: old.id,
          part: "body",
          offset: 0,
          text: "new attempt\n",
        }],
      });
      // The restart predates this capture: catch-up alone cannot clean the row.
      const page = await core.listMessages(id, {});
      assert(
        !page.catchup.some(function restart({ event }) {
          return event.op === "message.upsert" && event.restart;
        }),
      );
      let reply: Message | undefined = page.items[0];
      assert(reply.role === "assistant");
      assertEquals(reply.terminal, !snapshot);
      assertEquals(reply.time.completed, snapshot ? undefined : 2);
      assertEquals(reply.runStatus?.state, snapshot ? "running" : "done");
      assertEquals(reply.runStatus?.at, snapshot ? 3 : 2);
      assertEquals(
        reply.parts.map(function part({ id }) {
          return id;
        }),
        snapshot ? ["body"] : ["finish"],
      );
      if (snapshot) {
        for (const { event } of page.catchup) {
          reply = reduceMessage(reply, event);
        }
        assert(reply?.role === "assistant");
        assertEquals(
          reply.parts.some(function finish(part) {
            return part.kind === "step" && part.phase === "finish";
          }),
          false,
        );
        assert(JSON.stringify(reply).includes("new attempt"));
      }
    } finally {
      await core.stop();
    }
  });
}

Deno.test("Hosted V2 an already-observed API revert is not invalidated again by its delayed stage event", async function hostedDuplicateRevert() {
  const stage = {
    boundaryID: "msg_boundary",
    messageIDs: ["reply"],
    files: [],
  };
  let pulled: typeof stage | undefined;
  const { harness, sink, calls, reporter, liveStream, publication } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    {
      session: function getSession() {
        return Promise.resolve({ session: { ...session, revert: pulled } });
      },
    },
  );
  const { core } = harness;
  function invalidations() {
    return calls.filter(function invalidation([name]) {
      return name === "invalidate";
    }).length;
  }
  function revertOps() {
    return calls.flatMap(function revertOp([name, sessionID, value]) {
      const op = value as ContentOp | undefined;
      return name === "content" && sessionID === id &&
          op?.op === "session.revert"
        ? [op]
        : [];
    });
  }
  await core.start({ ...sink, retainedSessions: [] });
  try {
    assertEquals((await core.getSession(id)).revert, undefined);
    pulled = stage;
    assertEquals((await core.getSession(id)).revert, stage);
    const version = publication.replay.version(id);
    const epoch = publication.replay.clock(id).epoch;
    assertEquals(invalidations(), 1);
    core.subscriptions(id, 1);
    assertEquals((await core.getSession(id)).revert, undefined);
    const scope = { stream: liveStream(), session: id };
    reporter.transcript({
      ...scope,
      snapshot: { messages: [] },
      state: { revert: { ...stage } },
    });
    pulled = { ...stage, boundaryID: "pulled_only" };
    assertEquals((await core.getSession(id)).revert, stage);
    assertEquals(publication.replay.version(id), version);
    assertEquals(publication.replay.clock(id).epoch, epoch);
    assertEquals(invalidations(), 1);
    reporter.transcript({ ...scope, state: { revert: { ...stage } } });
    assertEquals(revertOps(), [{ op: "session.revert", ...stage }]);
    assertEquals(invalidations(), 1);

    reporter.transcript({ ...scope, state: { cleared: ["revert"] } });
    pulled = stage;
    assertEquals((await core.getSession(id)).revert, undefined);
    assertEquals(invalidations(), 2);
  } finally {
    await core.stop();
  }
});

Deno.test("Hosted failed keyed repair stays unavailable on normal page reads until explicit Retry", async function hostedFailedRepair() {
  const prefix: MessageFact = {
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [{ id: "prefix", kind: "text", text: "trusted prefix" }],
  };
  const repaired: MessageFact = {
    ...prefix,
    parts: [...prefix.parts, {
      id: "missing",
      kind: "text",
      text: "repaired line\nunfinished tail",
    }],
  };
  const first = Promise.withResolvers<{ message: MessageFact }>();
  const retry = Promise.withResolvers<{ message: MessageFact }>();
  const settle = Promise.withResolvers<{ message: MessageFact }>();
  const unavailable = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const keys: { id: SessionID; messageID: string }[] = [];
  let replacement: Message | undefined;
  let settled: Extract<ContentOp, { op: "part.upsert" }> | undefined;
  const { harness, sink, reporter, liveStream, calls, publication } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function listBodies() {
      return Promise.resolve({ items: [prefix] });
    },
    {
      message: function getMessage(key) {
        keys.push(key);
        return [first, retry, settle][Math.min(keys.length, 3) - 1].promise;
      },
    },
  );
  const { core } = harness;
  await core.start({
    ...sink,
    content(sessionID, op, clock) {
      sink.content(sessionID, op, clock);
      if (sessionID !== id) return;
      if (op.op === "message.upsert") {
        replacement = op.message;
        if (
          op.message.parts.some(function hasMissing(part) {
            return part.id === "missing";
          })
        ) replaced.resolve();
      }
      if (op.op === "part.upsert" && op.part.id === "missing") settled = op;
      if (op.op !== "stream.recovery") return;
      if (op.state === "unavailable") unavailable.resolve();
      if (op.state === "ready") ready.resolve();
    },
  });
  try {
    core.subscriptions(id, 1);
    const scope = { stream: liveStream(), session: id };
    reporter.transcript({ ...scope, snapshot: { messages: [prefix] } });
    reporter.transcript({
      ...scope,
      append: [{
        message: prefix.id,
        part: "missing",
        offset: 4,
        text: "tail",
      }],
    });
    const key = { id, messageID: prefix.id };
    const part = { messageID: prefix.id, partID: "missing" };
    assertEquals(keys, [key]);
    const pending = await core.listMessages(id, {});
    assertEquals(pending.recovering, [
      { ...part, generation: 1, state: "recovering" },
    ]);
    first.reject(new Error("keyed repair failed"));
    await unavailable.promise;

    for (let read = 0; read < 2; read++) {
      const page = await core.listMessages(id, {});
      assertEquals(page.recovering, [
        { ...part, generation: 1, state: "unavailable" },
      ]);
      assertEquals(page.items, pending.items);
      assertEquals(
        page.items[0].parts.map(function part({ id }) {
          return id;
        }),
        ["prefix"],
      );
      assertEquals(
        publication.source("prefix", id, prefix.id),
        "trusted prefix",
      );
      assertEquals(keys, [key]);
    }
    const retried = await core.listMessages(id, { retryRecovery: true });
    assertEquals(retried.recovering, [
      { ...part, generation: 2, state: "recovering" },
    ]);
    assertEquals(keys, [key, key]);
    retry.resolve({ message: repaired });
    await replaced.promise;
    assertEquals(
      replacement?.parts.map(function part({ id }) {
        return id;
      }),
      ["prefix", "missing"],
    );
    assert(JSON.stringify(replacement).includes("repaired line"));
    assert(!JSON.stringify(replacement).includes("unfinished tail"));
    assertEquals((await core.listMessages(id, {})).recovering, [
      { ...part, generation: 2, state: "recovering" },
    ]);
    assertEquals(keys, [key, key]);
    assertEquals(
      calls.filter(function pageRead([name]) {
        return name === "messages";
      }).length,
      5,
    );
    reporter.transcript({
      ...scope,
      ended: [{ message: prefix.id, part: "missing" }],
    });
    assert(JSON.stringify(settled).includes("unfinished tail"));
    // The previous read releases the slot in its finally continuation.
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    reporter.sessions({
      stream: scope.stream,
      activity: [{ session: id, state: "ended", reply: prefix.id }],
    });
    assertEquals(keys, [key, key, key]);
    settle.resolve({
      message: { ...repaired, time: { created: 1, completed: 2 } },
    });
    await ready.promise;
    assertEquals((await core.listMessages(id, {})).recovering, []);
    assertEquals(keys, [key, key, key]);
  } finally {
    first.resolve({ message: repaired });
    retry.resolve({ message: repaired });
    settle.resolve({ message: repaired });
    await core.stop();
  }
});

Deno.test("hosted point repair falls back only when messages.get is not served", async function hostedPointReader() {
  const original: MessageFact = {
    id: "msg_edit",
    role: "user",
    time: { created: 1 },
    parts: [{ id: "body", kind: "text", text: "original" }],
  };
  function edit(text: string): MessageFact {
    return { ...original, parts: [{ id: "body", kind: "text", text }] };
  }
  const failure = new Error("Worker could not read the exact key");
  for (const mode of ["worker", "fallback", "absent", "failure"] as const) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const key = { id, messageID: original.id };
    const workerCalls: ReaderReadInput[] = [];
    const adapterCalls: typeof key[] = [];
    const f = fixture(
      undefined,
      true,
      environment,
      undefined,
      undefined,
      async function listBodies() {
        entered.resolve();
        await release.promise;
        return { items: [original] };
      },
      {
        message(input) {
          adapterCalls.push(input);
          return Promise.resolve({ message: edit("adapter body") });
        },
      },
      undefined,
      {
        readMember(input, signal): Promise<ReaderReadResult> {
          signal.throwIfAborted();
          workerCalls.push(input);
          if (mode === "failure") return Promise.reject(failure);
          if (mode === "fallback") return Promise.resolve({ served: false });
          return Promise.resolve({
            served: true,
            value: mode === "absent" ? {} : { message: edit("worker body") },
          });
        },
        scope() {},
        release() {},
        hydrate() {
          return Promise.resolve();
        },
      },
    );
    const { harness: { core }, sink, reporter, liveStream } = f;
    await core.start(sink);
    try {
      core.subscriptions(id, 1);
      const scope = { stream: liveStream(), session: id };
      reporter.transcript({ ...scope, snapshot: { messages: [original] } });
      const reading = core.listMessages(id, {});
      await entered.promise;
      reporter.transcript({
        ...scope,
        invalid: { kind: "edit", from: key.messageID },
      });
      release.resolve();
      if (mode === "failure") {
        assert(await assertRejects(() => reading) === failure);
      } else if (mode === "absent") {
        await assertRejects(
          () => reading,
          Error,
          "Edited message unavailable",
        );
      } else {
        const page = await reading;
        assert(
          JSON.stringify(page.items).includes(
            mode === "worker" ? "worker body" : "adapter body",
          ),
        );
      }
      assertEquals(workerCalls, [{ member: "messages.get", input: key }]);
      assertEquals(adapterCalls, mode === "fallback" ? [key] : []);
    } finally {
      release.resolve();
      await core.stop();
    }
  }
});

function helperTask(messageID: string, childID: SessionID): MessageFact {
  return {
    id: messageID,
    role: "assistant",
    time: { created: 1 },
    parts: [{
      id: "task",
      kind: "tool",
      call: {
        callID: "task",
        kind: "task",
        status: "running",
        time: {},
        childSessionID: childID,
      },
    }],
  };
}

Deno.test("V2 helper demand starts only for acquired parent links and cancels with the last viewer", async function hostedHelperDemand() {
  const second = "tstv1-second" as SessionID;
  const third = "tstv1-third" as SessionID;
  const { harness, calls, sink, reporter, liveStream } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function listBodies({ before }) {
      return Promise.resolve({
        items: before === "older"
          ? [helperTask("older", second)]
          : [helperTask("newest", child)],
      });
    },
  );
  const { core } = harness;
  const signal = new AbortController().signal;
  function nativeDemand() {
    return calls.filter(function childDemand([op, args]) {
      return (op === "hold" || op === "release") &&
        (args as { ids: string[] }).ids.some(function helper(value) {
          return value !== id;
        });
    });
  }
  await core.start(sink);
  try {
    const stream = liveStream();
    reporter.transcript({
      stream,
      session: id,
      upsert: { messages: [helperTask("offscreen", third)] },
    });
    assertEquals(nativeDemand(), []);
    core.subscriptions(id, 1);
    await core.listMessages(id, {}, signal);
    await core.listMessages(id, { before: "older" }, signal);
    assertEquals(nativeDemand(), [["hold", { ids: [child] }], ["hold", {
      ids: [second],
    }]]);
    core.subscriptions(child, 1);
    reporter.transcript({
      stream,
      session: id,
      upsert: { messages: [helperTask("live", second)] },
    });
    reporter.transcript({
      stream,
      session: id,
      remove: { messages: ["older"] },
    });
    reporter.transcript({
      stream,
      session: id,
      remove: { parts: [{ message: "newest", part: "task" }] },
    });
    assertEquals(nativeDemand().length, 2);
    core.subscriptions(child, 0);
    assertEquals(nativeDemand().at(-1), ["release", { ids: [child] }]);
    reporter.transcript({
      stream,
      session: id,
      upsert: {
        parts: [{ message: "live", part: helperTask("live", third).parts[0] }],
      },
    });
    assertEquals(nativeDemand().slice(-2), [["release", { ids: [second] }], [
      "hold",
      { ids: [third] },
    ]]);
    core.subscriptions(id, 2);
    core.subscriptions(id, 1);
    assertEquals(nativeDemand().length, 5);
    core.subscriptions(id, 0);
    assertEquals(nativeDemand().at(-1), ["release", { ids: [third] }]);
    reporter.transcript({
      stream,
      session: id,
      upsert: { messages: [helperTask("unseen", third)] },
    });
    assertEquals(nativeDemand().length, 6);
    core.subscriptions(id, 1);
    await core.listMessages(id, {}, signal);
    reporter.transcript({
      stream,
      session: id,
      snapshot: { messages: [], complete: true },
    });
    assertEquals(nativeDemand().slice(-2), [["hold", { ids: [child] }], [
      "release",
      { ids: [child] },
    ]]);
    reporter.transcript({
      stream,
      session: id,
      upsert: { messages: [helperTask("delete", third)] },
    });
    reporter.sessions({ stream, remove: [id] });
    assertEquals(nativeDemand().slice(-2), [["hold", { ids: [third] }], [
      "release",
      { ids: [third] },
    ]]);
    core.subscriptions(id, 0);
    assertEquals(nativeDemand().length, 10);
  } finally {
    await core.stop();
  }
});

Deno.test("V2 acquired helper progress stays coherent through held refresh and source outage", async function hostedHelperOutage() {
  const { harness, calls, sink, reporter, liveStream } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function listBodies() {
      return Promise.resolve({ items: [helperTask("task-row", child)] });
    },
  );
  const { core } = harness;
  const signal = new AbortController().signal;
  const reply: MessageFact = {
    id: "child-reply",
    role: "assistant",
    revision: "same",
    time: { created: 1 },
    parts: [
      { id: "body", kind: "text", text: "irrelevant to progress" },
      {
        id: "tool",
        kind: "tool",
        call: {
          callID: "read",
          kind: "read",
          status: "running",
          time: { start: 2 },
          title: "Read",
        },
      },
    ],
  };
  function progress() {
    return calls.flatMap(function summaries([kind, session, value]) {
      const op = value as ContentOp | undefined;
      return kind === "content" && session === id && op?.op === "task.progress"
        ? [op.summary]
        : [];
    });
  }
  await core.start(sink);
  try {
    const stream = liveStream();
    core.subscriptions(id, 1);
    await core.listMessages(id, {}, signal);
    reporter.transcript({
      stream,
      session: child,
      snapshot: { messages: [reply], complete: true },
    });
    const first = progress()[0];
    assert(first);
    assertEquals(derivedValue(first.progress), {
      toolCount: 1,
      time: { start: 1 },
      current: { name: "read", title: "Read", startedAt: 2 },
    });
    reporter.transcript({
      stream,
      session: child,
      upsert: {
        parts: [{
          message: reply.id,
          part: { id: "body", kind: "text", text: "new text" },
        }],
      },
    });
    assertEquals(progress(), [first]);
    reporter.close({ stream });
    const offline = progress().at(-1);
    assertEquals(offline?.state, "unavailable");
    assertEquals(offline?.progress, first.progress);
    const next = reporter.open({}).stream;
    reporter.transcript({
      stream: next,
      session: child,
      snapshot: { messages: [reply], complete: true },
    });
    assertEquals(
      progress().map(function summary(value) {
        return [value.state, value.revision, value.progress];
      }),
      [
        ["ready", 1, first.progress],
        ["unavailable", 2, first.progress],
        ["ready", 3, first.progress],
      ],
    );
    reporter.transcript({
      stream: next,
      session: child,
      snapshot: { messages: [reply], complete: true },
    });
    const page = await core.listMessages(id, {}, signal);
    assertEquals(page.helpers[child], progress().at(-1));
    const part = page.items[0].parts[0];
    assertEquals(
      part.kind === "tool" && part.call.tool === "task" && part.call.progress,
      page.helpers[child],
    );
    core.subscriptions(id, 0);
    reporter.transcript({
      stream: next,
      session: child,
      remove: { messages: [reply.id] },
    });
    assertEquals(progress().length, 3);
    assertEquals(
      calls.filter(function bodyRead([name]) {
        return name === "messages";
      }).length,
      2,
    );
  } finally {
    await core.stop();
  }
});

for (const snapshot of [true, false]) {
  Deno.test(`V2 page publishes its body before scalar coverage and never reads that body twice (snapshot: ${snapshot})`, async function hostedPageMetadata() {
    const index = new IndexStore();
    const prompt: MessageFact = {
      id: "prompt",
      role: "user",
      agent: "original",
      time: { created: 1 },
      parts: [],
    };
    const reply: MessageFact = {
      id: "reply",
      role: "assistant",
      replyTo: prompt.id,
      time: { created: 2 },
      parts: [],
      questions: {
        messageID: "reply",
        turnID: prompt.id,
        timing: {
          start: 2,
          terminal: true,
          source: "native",
          busy: [],
          waits: [],
        },
        questions: [{ callID: "pulled" }],
      },
    };
    const removed: MessageFact = {
      ...reply,
      id: "removed",
      time: { created: 3 },
      questions: {
        ...reply.questions!,
        messageID: "removed",
        questions: [{ callID: "removed" }],
      },
    };
    const {
      harness,
      calls,
      sink,
      reporter,
      liveStream,
    } = fixture(
      undefined,
      true,
      environment,
      undefined,
      undefined,
      function listBodies() {
        reporter.transcript({
          stream: liveStream(),
          session: id,
          upsert: {
            messages: [
              { ...prompt, agent: "covered" },
              { ...prompt, id: "outside", time: { created: 10 } },
              {
                ...reply,
                questions: {
                  ...reply.questions!,
                  questions: [{ callID: "live-a", askedAt: 3 }, {
                    callID: "live-b",
                  }],
                },
              },
            ],
          },
          remove: { messages: [removed.id] },
        });
        return Promise.resolve({ items: [prompt, reply, removed] });
      },
    );
    const summary = knownDerived(
      {
        calls: 1,
        cost: 0,
        contextPeak: 1,
        tokens: {
          input: 1,
          output: 2,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
      "index",
      1,
    );
    let published: MessagePage | undefined, publishes = 0;
    await harness.core.start({
      ...sink,
      index,
      indexUpsert: function indexSession(row) {
        index.upsertMetadata(row);
      },
    });
    try {
      reporter.sessions({ stream: liveStream(), upsert: [session] });
      harness.core.subscriptions(id, 1);
      if (snapshot) {
        reporter.transcript({
          stream: liveStream(),
          session: id,
          snapshot: { messages: [], complete: false },
        });
      }
      const page = await harness.core.listMessages(id, {
        publish: function publish(body) {
          publishes++;
          published = body;
          assertEquals(body.turns.prompt, {
            boundary: { turnID: "prompt", complete: false },
          });
          index.applyDigest({
            id,
            revision: 1,
            summary: { state: "ready", revision: 1 },
            turns: {
              upsert: { prompt: summary, outside: summary },
              remove: [],
            },
            deleted: null,
          });
        },
      }, new AbortController().signal);
      assert(published);
      assertEquals(publishes, 1);
      assertEquals(page.items === published.items, true);
      assertEquals(
        page.items.map(function body(item) {
          return item.id;
        }),
        snapshot ? ["prompt", "reply"] : ["prompt", "reply", "removed"],
      );
      assertEquals(page.prompt, {
        id: "prompt",
        agent: snapshot ? "covered" : "original",
      });
      assertEquals(
        page.questionTurns?.map(function calls(turn) {
          return turn.calls;
        }),
        snapshot ? [["live-a", "live-b"]] : [["pulled"], ["removed"]],
      );
      assertEquals(page.turns, {
        prompt: { boundary: { turnID: "prompt", complete: false }, summary },
      });
      assertEquals(published.turns.prompt.summary, undefined);
      assertEquals(
        calls.filter(function nativeBodyRead([name]) {
          return name === "messages";
        }),
        [["messages", { id }]],
      );
    } finally {
      await harness.core.stop();
    }
  });
}

Deno.test("contract hosting: deferred providers make a start-bound attempt and observe changes", async function testHostedProviders() {
  const observed: unknown[] = [];
  const f = fixture(undefined, true, environment, {
    providers: {
      list(input) {
        observed.push(input);
        return Promise.resolve({
          items: [{
            id: "provider",
            name: "Provider",
            methods: [
              { kind: "key", label: "API key" },
              {
                kind: "oauth",
                id: "browser",
                label: "Browser",
                fields: [{ key: "region", type: "future" }],
              },
              { kind: "command", id: "cli", label: "CLI", command: ["login"] },
              {
                kind: "external",
                id: "outside",
                label: "Outside",
                source: {
                  description: "External",
                  state: "signed-out",
                  lastGood: "signed-in",
                },
              },
              { kind: "future", label: "Future" },
            ],
            connections: [
              {
                kind: "credential",
                id: "credential",
                method: "key",
                label: "Saved",
                needsAuth: true,
              },
              { kind: "environment", label: "Env", needsAuth: false },
              { kind: "future", label: "Future", needsAuth: false },
            ],
          }],
        });
      },
      models(input) {
        observed.push(input);
        return Promise.resolve({
          agents: { items: [{ id: "ask" }] },
          models: { items: [{ ref: { provider: "p", model: "m" } }] },
        });
      },
      start(input) {
        observed.push(input);
        return Promise.resolve(
          input.kind === "key" ? {} : { attemptID: "attempt" },
        );
      },
      attempt(input) {
        observed.push(input);
        return Promise.resolve({
          state: "pending",
          info: {
            kind: "oauth",
            expires: 10,
            mode: "code",
            url: "https://example.com",
            instructions: "Enter code",
          },
        });
      },
      complete(input) {
        observed.push(input);
        return Promise.resolve({});
      },
      cancel(input) {
        observed.push(input);
        return Promise.resolve({});
      },
      account(input) {
        observed.push(input);
        return Promise.resolve({});
      },
      refresh() {
        throw new Error("No legacy trigger");
      },
      signIn() {
        throw new Error("No terminal host");
      },
    },
  });
  await f.harness.core.start(f.sink);
  f.declare(["providers.list"]);
  assertEquals(f.harness.capabilities.providers, undefined);
  f.declare([
    "providers.list",
    "providers.start",
    "providers.attempt",
    "providers.complete",
    "providers.cancel",
    "providers.account",
    "providers.models",
    "providers.refresh",
    "providers.signIn",
  ]);
  const port = f.harness.capabilities.providers!;
  assert(port);
  assertEquals(port.signIn, undefined);
  let changed = 0;
  const unsubscribe = port.observe(function changedProvider() {
    changed++;
  });
  f.reporter.status({ changed: ["future", "providers"] });
  unsubscribe();
  f.reporter.status({ changed: ["providers"] });
  assertEquals(changed, 1);
  const [row] = await port.list({ directory: "/work" });
  assertEquals(
    row.methods.map(function kind(method) {
      return method.kind;
    }),
    ["key", "oauth", "command", "external", "external"],
  );
  const method = row.methods[4];
  assert(method.kind === "external");
  assertEquals(method.source?.reason, "Requires a newer OTK");
  assertEquals(
    row.connections.map(function kind(connection) {
      return connection.kind;
    }),
    ["credential", "environment"],
  );
  assertEquals((await port.readAgentModels!({ directory: "/work" })).agents, [{
    id: "ask",
    name: "ask",
  }]);
  assertEquals(
    await port.start({ kind: "key", integrationID: "provider", key: "fake" }),
    null,
  );
  const attempt = await port.start({
    directory: "/work",
    kind: "oauth",
    integrationID: "provider",
    methodID: "browser",
  });
  assert(attempt);
  assertEquals(attempt.info, {
    kind: "oauth",
    expires: 10,
    mode: "code",
    url: "https://example.com",
    instructions: "Enter code",
  });
  assertEquals(await attempt.status(), "pending");
  await attempt.complete("fake-code");
  await attempt.cancel();
  await port.account({
    directory: "/work",
    integrationID: "provider",
    connectionID: "credential",
    kind: "rename",
    label: "Other",
  });
  assertEquals(observed, [
    { workspace },
    { workspace },
    { kind: "key", integrationID: "provider", key: "fake" },
    {
      workspace,
      kind: "oauth",
      integrationID: "provider",
      methodID: "browser",
    },
    { attemptID: "attempt" },
    { attemptID: "attempt" },
    { attemptID: "attempt", code: "fake-code" },
    { attemptID: "attempt" },
    {
      workspace,
      kind: "rename",
      integrationID: "provider",
      connectionID: "credential",
      label: "Other",
    },
  ]);
  await f.harness.core.stop();
  assert(attempt.signal.aborted);
  await assertRejects(
    function statusAfterStop() {
      return attempt.status();
    },
    DOMException,
    "aborted",
  );
});

Deno.test("contract hosting: deferred forms retain location and question linkage across a live report", async function testHostedForms() {
  const inputs: unknown[] = [];
  const form = {
    id: "native-form",
    kind: "form",
    owner: { kind: "location", directory: "/work" },
    title: "Before",
    presentation: "question",
    questionID: "native-question",
    fields: [
      { key: "fallback", type: "future" },
      { key: "ok", type: "boolean", default: true },
      { key: "n", type: "number", minimum: 0 },
      { key: "m", type: "multiselect", options: [{ label: "A", value: "a" }] },
      { key: "url", type: "external", url: "https://example.com" },
      {
        key: "email",
        type: "string",
        format: "email",
        when: [{ key: "ok", op: "eq", value: true }],
      },
    ],
  };
  const f = fixture(undefined, true, environment, {
    forms: {
      list(input) {
        inputs.push(input);
        return Promise.resolve({ items: [form] });
      },
      reply(input) {
        inputs.push(input);
        return Promise.resolve({});
      },
      cancel(input) {
        inputs.push(input);
        return Promise.resolve({});
      },
    },
  });
  await f.harness.core.start(f.sink);
  f.declare(["forms.list", "forms.reply"]);
  assertEquals(f.harness.capabilities.forms, undefined);
  f.declare(["forms.list", "forms.reply", "forms.cancel"]);
  const port = f.harness.capabilities.forms!;
  let refreshes = 0;
  const unwatch = port.watch(function change() {
    refreshes++;
  });
  const loading = port.list({ directory: "/work" });
  f.reporter.requestsAtLocation!({
    stream: f.liveStream(),
    directory: "/work",
    upsert: [{ ...form, title: "Live" }],
  });
  const [row] = await loading;
  assertEquals(row.title, "Live");
  assertEquals(row.owner, { kind: "location", directory: "/work" });
  assertEquals(row.presentation, "question");
  assertEquals(row.questionID, "native-question");
  assertEquals(
    row.fields.map(function type(field) {
      return field.type;
    }),
    ["string", "boolean", "number", "multiselect", "external", "string"],
  );
  const removing = port.list({ directory: "/work" });
  f.reporter.requestsAtLocation!({
    stream: f.liveStream(),
    directory: "/work",
    complete: { authority: "current", ids: [] },
  });
  assertEquals(await removing, []);
  f.reporter.requests({
    stream: f.liveStream(),
    session: id,
    upsert: [{ ...form, owner: { kind: "session" }, ownerSessionID: id }],
  });
  assertEquals(
    reportedReads(f.harness.core)?.requestViews(id).at(0)?.request.id,
    form.id,
  );
  unwatch();
  f.reporter.requestsAtLocation!({
    stream: f.liveStream(),
    directory: "/work",
    remove: [form.id],
  });
  assertEquals(refreshes, 3);
  await port.reply(form.id, { ok: true });
  await port.cancel(form.id, "declined");
  assertEquals(inputs, [{ workspace }, { workspace }, {
    requestID: form.id,
    answer: { ok: true },
  }, { requestID: form.id, message: "declined" }]);
  await f.harness.core.stop();
});

Deno.test("contract hosting: native page evidence preserves off-page prompt, question and reply anchors", async function testNativePageFacts() {
  const notice = {
    code: "inbox.unavailable",
    retry: "none" as const,
    diagnosticID: "inbox",
  };
  const range = {
    turnID: "prompt",
    firstID: "question-step",
    lastID: "reply",
    complete: true,
  };
  const timing = {
    source: "native",
    start: 1,
    end: 3,
    terminal: true,
    busy: [{ start: 1, end: 2 }],
    waits: [],
  };
  const result = {
    items: [{
      id: "reply",
      role: "assistant",
      replyTo: "prompt",
      time: { created: 4 },
      parts: [],
    }],
    older: "opaque",
    page: {
      session: { ...session, title: "Page title", notices: [notice] },
      activePrompt: { messageID: "newer-prompt", model: { model: "native" } },
      replyRanges: [range],
      questionSteps: [
        {
          messageID: "question-step",
          turnID: "prompt",
          timing,
          questions: [{ callID: "q", askedAt: 2 }],
        },
        {
          messageID: "reply",
          turnID: "prompt",
          timing: { ...timing, start: 4, end: 5, busy: [{ start: 4, end: 5 }] },
          questions: [],
        },
      ],
    },
  };
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "messages.snapshot": { snapshot: () => Promise.resolve(result) },
    },
    undefined,
    () => Promise.resolve(result),
    {
      session() {
        throw new Error("A page carries its own native session evidence");
      },
    },
  );
  await f.harness.core.start(f.sink);
  f.declare(["messages.snapshot.snapshot"]);
  try {
    const { core } = f.harness;
    for (
      const page of [
        await core.listMessages(id, {}),
        await core.snapshotMessages!(id, {}),
      ]
    ) {
      assertEquals(page.session.title, "Page title");
      assertEquals(page.session.notices, [notice]);
      assertEquals(page.prompt, {
        id: "newer-prompt",
        model: { model: "native", provider: "" },
      });
      assertEquals(page.older, "opaque");
      assertEquals(page.turns, { prompt: { boundary: range } });
      assertEquals(
        page.questionTurns?.map((
          { firstID, lastID, calls },
        ) => [firstID, lastID, calls]),
        [
          ["question-step", "question-step", ["q"]],
          ["reply", "reply", []],
        ],
      );
      assertEquals(page.catchup, []);
    }
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("contract hosting: retained history validation uses replay witnesses without reading bodies", async function testHostedSnapshot() {
  const inputs: unknown[] = [];
  const f = fixture(undefined, true, environment, {
    "messages.snapshot": {
      snapshot(input) {
        inputs.push(input);
        if (inputs.length === 2) {
          f.publication.publish(id, {
            op: "message.remove",
            messageID: "record",
          });
        }
        return Promise.resolve({
          items: [{
            id: "record",
            role: "user",
            time: { created: 4 },
            parts: [],
          }],
        });
      },
    },
  });
  await f.harness.core.start(f.sink);
  f.declare([]);
  assertEquals(f.harness.core.snapshotMessages, undefined);
  f.declare(["messages.snapshot.snapshot"]);
  const core = f.harness.core;
  const scope = { messageIDs: ["record"] };
  const witness = await core.snapshotMessages!(id, {
    scope: { ...scope, validate: true },
  });
  assertEquals(witness.items, []);
  assertEquals(
    witness.revisions,
    f.publication.replay.revisions(id, scope.messageIDs),
  );
  assertEquals(inputs, []);
  const body = await core.snapshotMessages!(id, {
    scope: { ...scope, bodyOnly: true },
  });
  assertEquals(
    body.items.map(function messageID(message) {
      return message.id;
    }),
    ["record"],
  );
  assertEquals(body.revisions, witness.revisions);
  assertEquals(body.clock.epoch, witness.clock.epoch);
  assertEquals(inputs, [{ id, scope: { ...scope, bodyOnly: true } }]);
  assertEquals(
    f.publication.replay.revisions(id, scope.messageIDs),
    witness.revisions,
  );
  await assertRejects(
    function readRacedBody() {
      return core.snapshotMessages!(id, { scope });
    },
    Error,
    "Transcript capture was replaced",
  );
  const changed = await core.snapshotMessages!(id, {
    scope: { ...scope, validate: true },
  });
  assertEquals(
    changed.revisions,
    f.publication.replay.revisions(id, scope.messageIDs),
  );
  assert(changed.revisions?.record !== witness.revisions?.record);
  await core.stop();
  await core.start(f.sink);
  const again = await core.snapshotMessages!(id, {
    scope: { ...scope, validate: true },
  });
  assert(again.clock.epoch !== changed.clock.epoch);
  assertEquals(inputs.length, 2);
  await core.stop();
});

Deno.test("contract hosting: an archive witness stays held without a viewer and fences unseen mutations", async function testHostedArchiveWitness() {
  const holds: [string, readonly SessionID[]][] = [];
  const f = fixture(undefined, true, environment, {
    "sessions.live": {
      hold({ ids }) {
        holds.push(["hold", ids]);
        return Promise.resolve({});
      },
      release({ ids }) {
        holds.push(["release", ids]);
        return Promise.resolve({});
      },
    },
    "messages.snapshot": {
      snapshot() {
        throw new Error("Validation must not fetch bodies");
      },
    },
  });
  await f.harness.core.start(f.sink);
  try {
    const core = f.harness.core;
    const ids = ["record"];
    core.subscriptions(child, 1);
    const lease = core.retainArchiveWitness!(child, ids);
    const snapshot = await core.snapshotMessages!(child, {
      scope: { messageIDs: ids, validate: true },
    });
    assert(lease.matches(snapshot.clock.epoch, snapshot.revisions!));
    core.subscriptions(child, 0);
    assert(lease.matches(snapshot.clock.epoch, snapshot.revisions!));
    assertEquals(holds.filter(([, ids]) => ids.includes(child)), [
      ["hold", [child]],
    ]);
    f.publication.publish(child, { op: "message.remove", messageID: "record" });
    assert(!lease.matches(snapshot.clock.epoch, snapshot.revisions!));
    lease.release();
    assertEquals(holds.filter(([, ids]) => ids.includes(child)), [
      ["hold", [child]],
      ["release", [child]],
    ]);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("contract hosting: deferred usage shares replay clocks and revert evidence is synchronous", async function testUsageAndRevertWitnesses() {
  const inputs: unknown[] = [];
  let output = 2;
  const f = fixture(undefined, true, environment, {
    usage: {
      get(input) {
        inputs.push(input);
        return Promise.resolve({
          aggregation: "reported",
          calls: [{
            id: "call",
            model: { provider: "p", model: "m" },
            completed: true,
            cost: 3,
            time: { start: 1, end: 2 },
            timing: { state: "known", start: 1, end: 2, workingMs: 1 },
            tokens: {
              input: 1,
              output,
              reasoning: null,
              cache: { read: null, write: null },
            },
            tools: [{ id: "tool", name: "read" }],
          }],
        });
      },
    },
    "revert.commit": {
      latest(input) {
        inputs.push(input);
        return input.id === id ? { commit: { boundaryID: "old", at: 4 } } : {};
      },
    },
  });
  await f.harness.core.start(f.sink);
  f.declare([]);
  assertEquals(f.harness.capabilities.usage, undefined);
  assertEquals(f.harness.capabilities.revertCommit, undefined);
  f.declare(["usage.get", "revert.commit.latest"]);
  const { usage, revertCommit } = f.harness.capabilities;
  assertEquals(revertCommit?.latest(id), { boundaryID: "old", at: 4 });
  assertEquals(revertCommit?.latest(child), undefined);
  const a = await usage!.getUsage(id, "turn");
  assertEquals(a.summary.tokens.output, 2);
  assertEquals(a.clock, f.publication.replay.clock(id));
  assertEquals(a.version, f.publication.replay.version(id));
  assertEquals(a.calls[0].timing, {
    state: "known",
    start: 1,
    end: 2,
    workingMs: 1,
  });
  assertEquals(a.calls[0].tools, [{ id: "tool", name: "read" }]);
  await usage!.getUsage(id, "other");
  assertEquals(await usage!.getUsage(id, "turn"), a);
  output++;
  const pending = usage!.getUsage(id, "turn");
  f.publication.publish(id, { op: "message.remove", messageID: "live" });
  const changed = await pending;
  assertEquals(changed.summary.tokens.output, 3);
  assertEquals(changed.clock, a.clock);
  assertEquals(changed.version, a.version);
  assert(f.publication.replay.clock(id).seq > a.clock.seq);
  const again = await usage!.getUsage(id, "turn");
  assertEquals(again.clock, f.publication.replay.clock(id));
  assertEquals(again.version, f.publication.replay.version(id));
  assertEquals(inputs.slice(0, 3), [{ id }, { id: child }, {
    id,
    turnID: "turn",
  }]);
  await f.harness.core.stop();
});

Deno.test("host uses the declared usage reader and falls back to the same contract shape", async function testHostedUsageReader() {
  const readerTiming = {
    state: "known",
    start: 1,
    end: 9,
    workingMs: 5,
  } as const;
  const fallbackTiming = {
    state: "unknown",
    start: 1,
    terminal: true,
    reason: "missing-end",
    explanation: "No endpoint",
  } as const;
  const inputs: unknown[] = [];
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "index.background": {
        reads: ["usage.get"],
        setup() {
          return Promise.resolve({ setup: {} });
        },
      },
      usage: {
        get(input) {
          inputs.push(input);
          return Promise.resolve({ calls: [], timing: fallbackTiming });
        },
      },
    },
    undefined,
    undefined,
    undefined,
    {
      spawn() {
        return {
          read(input) {
            assertEquals(input.member, "usage.get");
            const request = input.input as { id: string; turnID: string };
            assertEquals(request.id, id);
            return Promise.resolve(
              request.turnID === "worker"
                ? { served: true, value: { calls: [], timing: readerTiming } }
                : { served: false },
            );
          },
          close() {
            return Promise.resolve();
          },
          terminate() {
            throw new Error("Cooperative reader must join");
          },
        };
      },
      report() {},
    },
  );
  await f.harness.core.start(f.sink);
  f.declare(["usage.get"]);
  const usage = f.harness.capabilities.usage!;
  const worker = await usage.getUsage(id, "worker");
  assertEquals(worker.summary.timing, readerTiming);
  assertEquals(worker.version, f.publication.replay.version(id));
  assertEquals(worker.clock, f.publication.replay.clock(id));
  assertEquals(inputs, []);
  assertEquals(
    (await usage.getUsage(id, "fallback")).summary.timing,
    fallbackTiming,
  );
  assertEquals(inputs, [{ id, turnID: "fallback" }]);
  await f.harness.core.stop();
});

Deno.test("usage reader facts preserve zero cost and omit unknown cost", function testUsageReadFacts() {
  const tokens = {
    input: 2,
    output: 3,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  const call = {
    id: "reply",
    turnID: "turn",
    model: { provider: "example", model: "test" },
    tokens,
    completed: true,
  };
  const timing = { state: "known", start: 1, end: 3, workingMs: 2 } as const;
  const facts = usageReadFacts({
    sessionID: id,
    turnID: "turn",
    revision: 1,
    calls: [{ ...call, cost: 0 }, { ...call, id: "unknown", cost: null }],
    summary: { calls: 2, tokens, contextPeak: 2, cost: null, timing },
  });
  const { turnID: _, ...fields } = call;
  assertEquals(facts, {
    calls: [{ ...fields, cost: 0 }, { ...fields, id: "unknown" }],
    timing,
  });
});

for (const managed of [false, true]) {
  Deno.test(`host uses the identity reader before the adapter (managed: ${managed})`, async function testHostedIdentityReader() {
    const failure = new Error("Identity source unavailable");
    let response: ReaderReadResult | Error = {
      served: true,
      value: {
        items: [{
          id: child,
          workspace: { ...workspace, path: "/worker" },
          parentID: id,
        }],
      },
    };
    function readMember(input: ReaderReadInput): Promise<ReaderReadResult> {
      assertEquals(input, {
        member: "sessions.identities",
        input: { ids: [id, child] },
      });
      return response instanceof Error
        ? Promise.reject(response)
        : Promise.resolve(response);
    }
    const { harness, calls, sink } = fixture(
      undefined,
      true,
      environment,
      {
        "index.background": {
          reads: ["sessions.identities"],
          setup() {
            return Promise.resolve({ setup: {} });
          },
        },
      },
      undefined,
      undefined,
      undefined,
      managed ? undefined : {
        spawn() {
          return {
            read: readMember,
            close() {
              return Promise.resolve();
            },
            terminate() {
              throw new Error("Cooperative reader must join");
            },
          };
        },
        report() {},
      },
      managed
        ? {
          readMember,
          scope() {},
          release() {},
          hydrate() {
            return Promise.resolve();
          },
        }
        : undefined,
    );
    const { core } = harness;
    const { signal } = new AbortController();
    function fallbackCalls() {
      return calls.filter(([name]) => name === "identities");
    }
    await core.start(sink);
    try {
      assertEquals(await core.identities([id, child], signal), [
        { id: child, directory: "/worker", parentID: id },
      ]);
      assertEquals(fallbackCalls(), []);

      response = { served: false };
      assertEquals(await core.identities([id, child], signal), [
        { id, directory: "/work" },
        { id: child, directory: "", parentID: id },
      ]);
      assertEquals(fallbackCalls(), [[
        "identities",
        { ids: [id, child] },
        signal,
      ]]);

      response = failure;
      assert(
        await assertRejects(() => core.identities([id, child], signal)) ===
          failure,
      );
      assertEquals(fallbackCalls().length, 1);
    } finally {
      await core.stop();
    }
  });
}

Deno.test("contract hosting: deferred directory catalog publishes changed results and releases the watch", async function testHostedDirectoryCatalog() {
  const inputs: unknown[] = [];
  let name = "Before";
  let watchSignal: AbortSignal | undefined;
  const f = fixture(undefined, true, environment, {
    "catalogs.directory": {
      watch(input, call) {
        inputs.push(input);
        watchSignal = call.signal;
        return Promise.resolve({
          paths: { style: "win32" },
          values: {
            agents: {
              state: "ready",
              value: [{
                id: "ask",
                name,
                color: "#112233",
                primary: true,
                mention: false,
              }],
            },
            commands: {
              state: "ready",
              value: [{ name: "inspect", source: "server", aliases: [] }],
            },
            files: {
              state: "refreshing",
              value: [{
                path: "file",
                canonicalPath: "C:\\root\\file",
                directory: false,
              }],
            },
            config: {
              state: "ready",
              value: [{ type: "document", order: 1 }, {
                type: "future",
                order: 2,
              }],
            },
            questions: {
              state: "ready",
              value: [{
                kind: "question",
                id: "q",
                owner: { kind: "session" },
                ownerSessionID: id,
              }],
            },
            resources: {
              state: "unavailable",
              failure: {
                code: "none",
                retry: "none",
                diagnosticID: "catalog-fail",
              },
            },
            resourceTemplates: { state: "unsupported" },
          },
        });
      },
      demand(input) {
        inputs.push(input);
        return Promise.resolve({});
      },
      refresh(input) {
        inputs.push(input);
        return Promise.resolve({});
      },
    },
  });
  await f.harness.core.start(f.sink);
  f.declare(["catalogs.directory.watch", "catalogs.directory.demand"]);
  assertEquals(f.harness.capabilities.catalogs, undefined);
  f.declare([
    "catalogs.directory.watch",
    "catalogs.directory.demand",
    "catalogs.directory.refresh",
  ]);
  const port = f.harness.capabilities.catalogs!;
  const abort = new AbortController();
  const change = Promise.withResolvers<
    Awaited<ReturnType<typeof port.watch>>
  >();
  let publications = 0;
  const first = await port.watch(
    "/work",
    function update(value) {
      publications++;
      change.resolve(value);
    },
    abort.signal,
    true,
  );
  assertEquals(first.paths, { style: "win32", separator: "\\" });
  assertEquals(first.values.agents?.value?.[0].name, "Before");
  assertEquals(first.values.commands?.value?.[0].name, "inspect");
  assertEquals(first.values.questions?.value, [{
    id: "q",
    sessionID: id,
    questions: [],
  }]);
  assertEquals(first.values.config?.value, [{ type: "document", order: 1 }]);
  assertEquals(first.values.files?.transferState, "refreshing");
  assertEquals(first.values.resources?.failure?.code, "none");
  assertEquals(first.values.resourceTemplates, undefined);
  await port.demand("/work", { kinds: ["agents"], intent: "consumer" });
  await port.refresh("/work", undefined, ["agents"]);
  name = "After";
  f.reporter.status({ changed: ["catalogs.directory"] });
  const next = await change.promise;
  assertEquals(next.values.agents?.value?.[0].name, "After");
  assertEquals(next.generation, first.generation);
  assert(next.revision > first.revision);
  assertEquals(next.values.files?.revision, first.values.files?.revision);
  abort.abort();
  assert(watchSignal?.aborted);
  f.reporter.status({ changed: ["catalogs.directory"] });
  assertEquals(publications, 1);
  assertEquals(inputs, [
    { workspace, files: true },
    { workspace, kinds: ["agents"], intent: "consumer" },
    { workspace, kinds: ["agents"] },
    { workspace, files: true },
  ]);
  await f.harness.core.stop();
});

Deno.test("an empty permissions pull lets a permissions-only adapter hand an after-idle prompt", async function testPermissionsOnlyDelivery() {
  const index = new IndexStore();
  const pulls: SessionID[] = [];
  const pending = Promise.withResolvers<{ items: [] }>();
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        start() {
          const { stream } = report.open({});
          report.sessions({
            stream,
            upsert: [{
              ...session,
              activity: { session: id, state: "idle" },
              activityAuthority: "current",
            }],
          });
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.resolve({ session }),
          identities: () => Promise.resolve({ items: [] }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: { list: () => Promise.resolve({ items: [] }) },
        capabilities: {
          permissions: {
            list({ id }) {
              pulls.push(id);
              return pending.promise;
            },
            reply: () => Promise.resolve({}),
          },
          prompt: {
            send: ({ correlation }) =>
              Promise.resolve({ correlation, state: "accepted" }),
            abort: () => Promise.resolve({}),
          },
          "prompt.delivery": { queue: "after-idle" },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment,
    settings,
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  try {
    await harness.core.start({
      index,
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert: (row) => index.upsertMetadata(row),
    });
    const { permissions, prompt } = harness.capabilities;
    assert(permissions && prompt?.delivery);
    const listed = permissions.listPermissions(
      id,
      new AbortController().signal,
    );
    pending.resolve({ items: [] });
    assertEquals(await listed, []);
    assertEquals(pulls, [id]);
    const reads = reportedReads(harness.core);
    assert(reads);
    assertEquals(reads.requestViews(id), []);
    const metadata = index.getMetadata(id);
    assertEquals(metadata?.activityAuthority, "current");
    assertEquals(metadata?.activity?.permissions, { keys: [], fresh: true });
    assertEquals(metadata?.activity?.inputs, { keys: [], fresh: true });
    assertEquals(
      decideDelivery(
        { messageID: "m", intent: "queue", state: { phase: "admitted" } },
        [],
        prompt.delivery,
        { connected: true, available: true, metadata },
      ),
      { kind: "hand", mode: "idle" },
    );
  } finally {
    await harness.core.stop();
  }
});

Deno.test("host starts and replaces the reader, falls back on its missing reads and joins it before detach", async function testHostedReader() {
  const calls: string[] = [];
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "index.background": {
        reads: ["history.entry"],
        setup() {
          assert(f.calls.some(([kind]) => kind === "start"));
          calls.push("setup");
          return Promise.resolve({ setup: { directory: "/native" } });
        },
      },
      history: {
        entry() {
          calls.push("fallback");
          return Promise.resolve({});
        },
        list() {
          calls.push("list");
          return Promise.resolve({ items: [] });
        },
        attachment() {
          return Promise.resolve({
            attachment: { name: "f", mime: "m", dataBase64: "" },
          });
        },
        attachments() {
          return Promise.resolve({ items: [] });
        },
      },
    },
    undefined,
    undefined,
    undefined,
    {
      spawn({ name, generation, setup }) {
        assertEquals(name, "test-reader");
        assertEquals(setup, { directory: "/native" });
        calls.push(`spawn:${generation}`);
        return {
          read(input) {
            assertEquals(input, {
              member: "history.entry",
              input: { id, message: "m" },
            });
            calls.push(`read:${generation}`);
            return Promise.resolve(
              generation === 1
                ? { served: true, value: {} }
                : { served: false },
            );
          },
          close() {
            assert(!f.calls.some(([kind]) => kind === "stop"));
            calls.push(`close:${generation}`);
            return Promise.resolve();
          },
          terminate() {
            throw new Error("cooperative worker must join");
          },
        };
      },
      report() {},
    },
  );
  await f.harness.core.start(f.sink);
  const history = f.harness.capabilities.history!;
  const { signal } = new AbortController();
  assertEquals(await history.entry(id, "m", signal), undefined);
  assertEquals(await history.listHistory(signal), []);
  f.readerSetupChanged();
  assertEquals(await history.entry(id, "m", signal), undefined);
  await f.harness.core.stop();
  assert(f.calls.some(([kind]) => kind === "stop"));
  assertEquals(calls, [
    "setup",
    "spawn:1",
    "read:1",
    "list",
    "close:1",
    "setup",
    "spawn:2",
    "read:2",
    "fallback",
    "close:2",
  ]);
});

Deno.test("a host read interrupted by reader replacement uses the adapter fallback", async function testReaderFallback() {
  const entered = Promise.withResolvers<void>();
  let fallback = 0;
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "index.background": {
        reads: ["history.entry"],
        setup: () => Promise.resolve({ setup: null }),
      },
      history: {
        entry() {
          fallback++;
          return Promise.resolve({});
        },
        list: () => Promise.resolve({ items: [] }),
        attachment: () =>
          Promise.resolve({
            attachment: { name: "f", mime: "m", dataBase64: "" },
          }),
        attachments: () => Promise.resolve({ items: [] }),
      },
    },
    undefined,
    undefined,
    undefined,
    {
      spawn() {
        return {
          read(_input, signal) {
            entered.resolve();
            return new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            });
          },
          close: () => Promise.resolve(),
          terminate() {
            throw new Error("cooperative reader must join");
          },
        };
      },
      report() {},
    },
  );
  try {
    await f.harness.core.start(f.sink);
    const { signal } = new AbortController();
    const history = f.harness.capabilities.history!;
    const reading = history.entry(id, "m", signal);
    void reading.catch(() => {});
    await entered.promise;
    f.readerSetupChanged();
    assertEquals(await reading, undefined);
    assertEquals(fallback, 1);
    assertEquals(signal.aborted, false);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("host advertises complete declared groups and retains their identity", async function testGroupDeclarations() {
  const { harness, sink, declare } = fixture(undefined, true, environment, {
    commands: {
      run: function run() {
        return Promise.resolve({});
      },
      list: function list() {
        return Promise.resolve({ items: [] });
      },
    },
  });
  const { core } = harness;
  await core.start(sink);
  const original = harness.capabilities.commands;
  assert(original);
  assert(original === harness.capabilities.commands);
  declare(["commands.run"]);
  assertEquals(harness.capabilities.commands, undefined);
  declare(["commands.run", "commands.list"]);
  const restored = harness.capabilities.commands;
  assert(restored);
  declare(["commands.list", "commands.run"]);
  assert(restored === harness.capabilities.commands);
  declare([]);
  assertEquals(harness.capabilities.commands, undefined);
  await core.stop();
  await core.start(sink);
  assert(harness.capabilities.commands);
  await core.stop();
});

for (const resubscribe of [false, true]) {
  Deno.test(`V2 page crosses last unsubscribe (resubscribed: ${resubscribe})`, async function testBorrowedPage() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { harness, sink } = fixture(
      undefined,
      true,
      environment,
      undefined,
      function beforeMessages() {
        entered.resolve();
        return release.promise;
      },
    );
    const { core } = harness;
    const signal = new AbortController().signal;
    await core.start(sink);
    core.subscriptions(id, 1);
    const pending = core.listMessages(id, {}, signal);
    try {
      await entered.promise;
      core.subscriptions(id, 0);
      if (resubscribe) core.subscriptions(id, 1);
      assertEquals(signal.aborted, false);
      release.resolve();
      const first = await pending;
      assertEquals(
        first.items.map(function getID(item) {
          return item.id;
        }),
        ["history"],
      );
      if (!resubscribe) core.subscriptions(id, 1);
      const next = await core.listMessages(id, {}, signal);
      assertEquals(next.clock.epoch === first.clock.epoch, resubscribe);
    } finally {
      release.resolve();
      await pending.catch(function failed() {});
      await core.stop();
    }
  });
}

const ref = { message: "m", part: "p" };
const oldRef = { messageID: "m", partID: "p" };
const uploaded = { name: "sample.png", mime: "image/png", dataBase64: "YQ==" };
const oldUpload = { kind: "file", source: "upload", ...uploaded };

Deno.test("hosted image lists use the same A10 member and preserve paging", async function testImageListReader() {
  const input = {
    id,
    source: "attached" as const,
    before: [9, "previous", "part"] as [number, string, string],
    filter: "sample",
    limit: 2,
  };
  const page = {
    items: [{
      ...ref,
      source: "attached",
      name: uploaded.name,
      mime: uploaded.mime,
      created: 3,
    }],
    cursor: { ...ref, sequence: 7 },
    count: 5,
    complete: false,
  };
  let response: "worker" | "fallback" | "failure" = "worker";
  let adapterReads = 0;
  const f = fixture(
    undefined,
    true,
    environment,
    {
      images: {
        list() {
          adapterReads++;
          return Promise.resolve({ items: [], count: 0, complete: true });
        },
        attachment: () => Promise.resolve({}),
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readMember(request, signal): Promise<ReaderReadResult> {
        signal.throwIfAborted();
        assertEquals(request, {
          member: "images.list",
          input: {
            ...input,
            before: { sequence: 9, message: "previous", part: "part" },
          },
        });
        if (response === "failure") {
          return Promise.reject(new Error("Native image index unavailable"));
        }
        return Promise.resolve(
          response === "worker"
            ? { served: true, value: page }
            : { served: false },
        );
      },
      scope() {},
      release() {},
      hydrate: () => Promise.resolve(),
    },
  );
  await f.harness.core.start(f.sink);
  try {
    f.declare(["images.list", "images.attachment"]);
    const images = f.harness.capabilities.images!;
    assertEquals(await images.list(input), {
      id,
      count: 5,
      complete: false,
      items: [{
        ...oldRef,
        source: "attached",
        name: uploaded.name,
        mime: uploaded.mime,
        created: 3,
      }],
      next: [7, ref.message, ref.part],
    });
    assertEquals(adapterReads, 0);
    response = "failure";
    await assertRejects(() => images.list(input));
    assertEquals(adapterReads, 0);
    response = "fallback";
    assertEquals(await images.list(input), {
      id,
      items: [],
      count: 0,
      complete: true,
    });
    assertEquals(adapterReads, 1);
  } finally {
    await f.harness.core.stop();
  }
});

const recalled = {
  input: "text",
  mode: "normal",
  parts: [{ kind: "text", text: "text" }],
  time: 3,
};
const receipt = {
  state: "queued",
  message: "native",
  correlation: "corr",
  delivery: "queue",
  ahead: ["prompt"],
};
const oldReceipt = {
  state: "queued",
  messageID: "native",
  delivery: "queue",
  ahead: ["prompt"],
} as const;
const settingsFact = {
  project: { id: "native-project" },
  workspace,
  fields: ["name", "example.extra"],
  values: { name: "before" },
};
const legacySettings = {
  projectID: "native-project",
  directory: "/work",
  fields: ["name"],
  values: { name: "before", icon: "", color: "", startScript: "" },
  colors: [],
  hints: [],
};
const source = { kind: "packet", preview: "raw", bytes: 3, truncated: false };
const revert = {
  boundaryID: "m",
  messageIDs: ["m"],
  files: [],
  prompt: recalled,
};

function maximal() {
  const captured: { name: string; input: unknown; signal: AbortSignal }[] = [];
  let pendingWarm: { resolve(value: { leaseID: string }): void } | undefined;
  function record<T>(name: string, value: T) {
    return function callMember(input: unknown, call: Call): Promise<T> {
      captured.push({ name, input, signal: call.signal });
      return Promise.resolve(value);
    };
  }
  const f = fixture(undefined, true, environment, {
    commands: {
      run: record("commands.run", { receipt }),
      list: record("commands.list", {
        items: [{ name: "summarize", source: "example.command" }],
      }),
    },
    files: {
      find: record("files.find", {
        items: [{ path: "notes.md", directory: false }],
      }),
    },
    history: {
      entry: record("history.entry", { entry: recalled }),
      list: record("history.list", { items: [recalled] }),
      attachment: record("history.attachment", { attachment: uploaded }),
      attachments: record("history.attachments", {
        items: [{ ref, attachment: uploaded }],
      }),
    },
    prompt: {
      send: record("prompt.send", receipt),
      abort: record("prompt.abort", {}),
      findSubmission: record("prompt.findSubmission", { receipt }),
      checkSubmission: record("prompt.checkSubmission", {
        state: "present",
        receipt,
      }),
      withdraw: record("prompt.withdraw", { state: "withdrawn" }),
    },
    "prompt.delivery": {
      queue: "native",
      steer: true,
      recall: "native-pending",
      interruptScope: "example.interrupt",
      commandIdentity: false,
    },
    questions: {
      list: record("questions.list", {
        items: [{
          kind: "question",
          id: "q",
          questions: [{
            text: "Choose",
            options: [{ label: "yes" }],
            multiple: false,
            custom: false,
          }],
        }],
      }),
      answer: record("questions.answer", {}),
    },
    "sessions.actions": {
      rename: record("sessions.actions.rename", {
        session: { ...session, title: "Renamed" },
      }),
      remove: record("sessions.actions.remove", {}),
      fork: record("sessions.actions.fork", {
        session: { ...session, id: child, parentID: id },
      }),
      compact: record("sessions.actions.compact", {}),
      archive: record("sessions.actions.archive", {
        session: { ...session, archived: true },
      }),
    },
    revert: {
      revert: record("revert.revert", { session: { ...session, revert } }),
    },
    "revert.code": {
      revert: record("revert.code.revert", { session: { ...session, revert } }),
    },
    restore: {
      restore: record("restore.restore", { session }),
      settle: record("restore.settle", { session }),
    },
    shell: { run: record("shell.run", { receipt }) },
    "shell.terminate": { terminate: record("shell.terminate.terminate", {}) },
    images: {
      list: record("images.list", {
        items: [{
          ...ref,
          source: "attached",
          name: uploaded.name,
          mime: uploaded.mime,
          created: 3,
        }],
        count: 1,
        complete: false,
        cursor: { ...ref, sequence: 10 },
      }),
      attachment: record("images.attachment", { attachment: uploaded }),
    },
    source: {
      read: record("source.read", {
        source: { ...source, payload: "private raw data" },
      }),
    },
    "projects.native": {
      read: record("projects.native.read", { settings: settingsFact }),
      edit: record("projects.native.edit", {
        settings: { ...settingsFact, values: { name: "after" } },
      }),
    },
    activity: {
      activeSessions: record("activity.activeSessions", { count: 3 }),
    },
    "models.warm": {
      warm(input, call) {
        captured.push({ name: "models.warm.warm", input, signal: call.signal });
        const lease = Promise.withResolvers<{ leaseID: string }>();
        pendingWarm = lease;
        return lease.promise;
      },
      release: record("models.warm.release", {}),
    },
    "sessions.create": {
      idempotency: "witness",
      create: record("sessions.create.create", {
        session: { ...session, revert },
      }),
      find: record("sessions.create.find", { session }),
    },
  });
  function resolveWarm(leaseID: string) {
    pendingWarm!.resolve({ leaseID });
  }
  return { ...f, captured, resolveWarm };
}

type Case = {
  name: string;
  group: keyof ReturnType<typeof maximal>["harness"]["capabilities"];
  members: readonly string[];
  input: unknown;
  expected: unknown;
  invoke(f: ReturnType<typeof maximal>, signal: AbortSignal): unknown;
};

const readCases: Case[] = [
  {
    name: "commands.list",
    group: "commands",
    members: ["commands.run", "commands.list"],
    input: { id },
    expected: [{ name: "summarize", source: "unknown", aliases: [] }],
    invoke(f, s) {
      return f.harness.capabilities.commands!.listCommands(id, s);
    },
  },
  {
    name: "files.find",
    group: "files",
    members: ["files.find"],
    input: { id, query: "notes" },
    expected: [{ path: "notes.md", directory: false }],
    invoke(f, s) {
      return f.harness.capabilities.files!.findFiles(id, "notes", s);
    },
  },
  {
    name: "history.entry",
    group: "history",
    members: [
      "history.entry",
      "history.list",
      "history.attachment",
      "history.attachments",
    ],
    input: { id, message: "m" },
    expected: recalled,
    invoke(f, s) {
      return f.harness.capabilities.history!.entry(id, "m", s);
    },
  },
  {
    name: "history.list",
    group: "history",
    members: [
      "history.entry",
      "history.list",
      "history.attachment",
      "history.attachments",
    ],
    input: { workspace },
    expected: [recalled],
    invoke(f, s) {
      return f.harness.capabilities.history!.listHistory(s, "/work");
    },
  },
  {
    name: "history.attachment",
    group: "history",
    members: [
      "history.entry",
      "history.list",
      "history.attachment",
      "history.attachments",
    ],
    input: { ref },
    expected: oldUpload,
    invoke(f, s) {
      return f.harness.capabilities.history!.attachment(oldRef, s);
    },
  },
  {
    name: "history.attachments",
    group: "history",
    members: [
      "history.entry",
      "history.list",
      "history.attachment",
      "history.attachments",
    ],
    input: { refs: [ref] },
    expected: [{ ref: oldRef, part: oldUpload }],
    invoke(f, s) {
      return f.harness.capabilities.history!.attachments([oldRef], s);
    },
  },
  {
    name: "questions.list",
    group: "questions",
    members: ["questions.list", "questions.answer"],
    input: { id },
    expected: [{
      id: "q",
      sessionID: id,
      questions: [{
        text: "Choose",
        options: [{ label: "yes" }],
        multiple: false,
        custom: false,
      }],
    }],
    invoke(f, s) {
      return f.harness.capabilities.questions!.listQuestions(id, s);
    },
  },
  {
    name: "images.list",
    group: "images",
    members: ["images.list", "images.attachment"],
    input: {
      id,
      source: "attached",
      before: { ...ref, sequence: 8 },
      limit: 2,
    },
    expected: {
      id,
      count: 1,
      complete: false,
      items: [{
        ...oldRef,
        source: "attached",
        name: uploaded.name,
        mime: uploaded.mime,
        created: 3,
      }],
      next: [10, "m", "p"],
    },
    invoke(f, s) {
      return f.harness.capabilities.images!.list({
        id,
        source: "attached",
        before: [8, "m", "p"],
        limit: 2,
      }, s);
    },
  },
  {
    name: "images.attachment",
    group: "images",
    members: ["images.list", "images.attachment"],
    input: { id, ref, maxBytes: 8 },
    expected: oldUpload,
    invoke(f, s) {
      return f.harness.capabilities.images!.attachment({
        sessionID: id,
        ...oldRef,
        maxBytes: 8,
      }, s);
    },
  },
  {
    name: "source.read",
    group: "source",
    members: ["source.read"],
    input: { id, ref: "opaque" },
    expected: source,
    invoke(f, s) {
      return f.harness.capabilities.source!.getSource(id, "opaque", s);
    },
  },
  {
    name: "projects.native.read",
    group: "projectEdit",
    members: ["projects.native.read", "projects.native.edit"],
    input: { workspace },
    expected: legacySettings,
    invoke(f, s) {
      return f.harness.capabilities.projectEdit!.read("/work", s);
    },
  },
];

for (const { name, group, members, input, expected, invoke } of readCases) {
  Deno.test(`contract hosting: ${name} round trips and is hidden without declaration`, async function testReadMember() {
    const f = maximal();
    await f.harness.core.start(f.sink);
    f.declare(members.filter(function other(member) {
      return member !== name;
    }));
    assertEquals(f.harness.capabilities[group], undefined);
    f.declare(members);
    const { signal } = new AbortController();
    assertEquals(await invoke(f, signal), expected);
    if (name === "questions.list") {
      assertEquals(f.captured.length, 1);
      assertEquals(f.captured[0].name, name);
      assertEquals(f.captured[0].input, input);
      assertEquals(f.captured[0].signal.aborted, false);
    } else {
      assertEquals(f.captured, [{ name, input, signal }]);
    }
    await f.harness.core.stop();
  });
}

type Mutation = Omit<Case, "invoke"> & {
  invoke(
    ports: Harness["capabilities"],
    operation: OperationContext,
  ): Promise<unknown>;
};
const actions = [
  "sessions.actions.rename",
  "sessions.actions.remove",
  "sessions.actions.fork",
  "sessions.actions.compact",
];
const mutations: Mutation[] = [
  {
    name: "commands.run",
    group: "commands",
    members: ["commands.run", "commands.list"],
    input: {
      id,
      command: "summarize",
      arguments: "arg",
      skill: { name: "summary" },
      correlation: "corr",
      selection: { agent: "a" },
      selectionEdits: ["agent"],
      parts: [{
        kind: "file",
        source: "history",
        name: "old.png",
        mime: "image/png",
        size: 4,
        message: "m",
        part: "p",
      }],
    },
    expected: oldReceipt,
    invoke(p, op) {
      return p.commands!.command({
        sessionID: id,
        messageID: "corr",
        command: "summarize",
        arguments: "arg",
        skill: { name: "summary" },
        agent: "a",
        selectionEdits: ["agent"],
        parts: [{
          kind: "file",
          source: "history",
          name: "old.png",
          mime: "image/png",
          size: 4,
          ...oldRef,
        }],
      }, op);
    },
  },
  {
    name: "questions.answer",
    group: "questions",
    members: ["questions.list", "questions.answer"],
    input: { requestID: "q", answers: [["yes"]] },
    expected: undefined,
    invoke(p, op) {
      return p.questions!.answerQuestion("q", [["yes"]], op);
    },
  },
  {
    name: "sessions.actions.rename",
    group: "sessionActions",
    members: actions,
    input: { id, title: "Renamed" },
    expected: "Renamed",
    async invoke(p, op) {
      return (await p.sessionActions!.rename(id, "Renamed", op)).title;
    },
  },
  {
    name: "sessions.actions.remove",
    group: "sessionActions",
    members: actions,
    input: { id },
    expected: undefined,
    invoke(p, op) {
      return p.sessionActions!.remove(id, op);
    },
  },
  {
    name: "sessions.actions.fork",
    group: "sessionActions",
    members: actions,
    input: { id, through: "m" },
    expected: [child, id],
    async invoke(p, op) {
      const result = await p.sessionActions!.fork(id, "m", op);
      return [result.id, result.parentID];
    },
  },
  {
    name: "sessions.actions.compact",
    group: "sessionActions",
    members: actions,
    input: { id, model: { provider: "provider", model: "model" } },
    expected: undefined,
    invoke(p, op) {
      return p.sessionActions!.compact(id, {
        provider: "provider",
        model: "model",
      }, op);
    },
  },
  {
    name: "sessions.actions.archive",
    group: "sessionArchive",
    members: ["sessions.actions.archive"],
    input: { id, archived: true },
    expected: true,
    async invoke(p, op) {
      return (await p.sessionArchive!.archive(id, true, op)).archived;
    },
  },
  {
    name: "revert.revert",
    group: "revert",
    members: ["revert.revert"],
    input: { id, message: "m" },
    expected: revert,
    async invoke(p, op) {
      return (await p.revert!.revert(id, "m", op)).revert;
    },
  },
  {
    name: "revert.code.revert",
    group: "revertCode",
    members: ["revert.code.revert"],
    input: { id, message: "m" },
    expected: revert,
    async invoke(p, op) {
      return (await p.revertCode!.revert(id, "m", op)).revert;
    },
  },
  {
    name: "restore.restore",
    group: "restore",
    members: ["restore.restore"],
    input: { id },
    expected: [id, undefined],
    async invoke(p, op) {
      const result = await p.restore!.restore(id, op);
      return [result.id, result.revert];
    },
  },
  {
    name: "shell.run",
    group: "shell",
    members: ["shell.run"],
    input: {
      id,
      correlation: "corr",
      command: "echo sample",
      selection: { agent: "a" },
    },
    expected: oldReceipt,
    invoke(p, op) {
      return p.shell!.shell({
        sessionID: id,
        messageID: "corr",
        command: "echo sample",
        agent: "a",
      }, op);
    },
  },
  {
    name: "shell.terminate.terminate",
    group: "shell.terminate",
    members: ["shell.terminate.terminate"],
    input: { id, shellID: "handle" },
    expected: undefined,
    invoke(p, op) {
      return p["shell.terminate"]!.terminate(id, "handle", op);
    },
  },
];

function operation(): OperationContext {
  return {
    signal: new AbortController().signal,
    key: { clientID: "client", key: "op-key", window: "w" },
    beforeEffect: function beforeEffect() {
      return Promise.resolve();
    },
    checkpoint: function checkpoint() {
      return Promise.resolve();
    },
    progress: function progress() {},
  };
}

for (const { name, group, members, input, expected, invoke } of mutations) {
  Deno.test(`contract hosting: ${name} round trips and is hidden without declaration`, async function testMutationMember() {
    const f = maximal();
    await f.harness.core.start(f.sink);
    f.declare(members.filter(function other(member) {
      return member !== name;
    }));
    assertEquals(f.harness.capabilities[group], undefined);
    f.declare(members);
    const op = operation();
    assertEquals(await invoke(f.harness.capabilities, op), expected);
    assertEquals(f.captured, [{ name, input, signal: op.signal }]);
    await f.harness.core.stop();
  });
}

Deno.test("contract hosting: optional prompt evidence, withdrawal and delivery", async function testPromptEvidence() {
  const f = maximal(), op = operation(), { signal } = new AbortController();
  const base = ["prompt.send", "prompt.abort"];
  const { core } = f.harness;
  await core.start(f.sink);
  f.declare(base);
  assertEquals(f.harness.capabilities.prompt!.findSubmission, undefined);
  assertEquals(f.harness.capabilities.prompt!.checkSubmission, undefined);
  assertEquals(f.harness.capabilities.prompt!.withdraw, undefined);
  assertEquals(f.harness.capabilities.prompt!.delivery, undefined);
  assertEquals(f.harness.capabilities.promptDelivery, undefined);
  const names = [
    "prompt.findSubmission",
    "prompt.checkSubmission",
    "prompt.withdraw",
  ];
  f.declare([...base, ...names, "prompt.delivery"]);
  const p = f.harness.capabilities.prompt!;
  assertEquals(await p.findSubmission!(id, "corr", signal), oldReceipt);
  assertEquals(await p.checkSubmission!(id, "corr", signal), {
    state: "present",
    receipt: oldReceipt,
  });
  assertEquals(await p.withdraw!(id, "corr", op), { state: "withdrawn" });
  assertEquals(
    f.captured,
    names.map(function callAt(name, i) {
      return {
        name,
        input: { id, correlation: "corr" },
        signal: i === 2 ? op.signal : signal,
      };
    }),
  );
  assertEquals(p.delivery, {
    queue: "native",
    steer: true,
    recall: "native-pending",
    interruptScope: "session",
    commandIdentity: false,
    shellPrompt: true,
  });
  assertEquals(f.harness.capabilities.promptDelivery, true);
  await core.stop();
});

Deno.test("the host supplies an ordered prompt correlation when the caller omitted it", async function testPromptCorrelation() {
  const f = maximal();
  await f.harness.core.start(f.sink);
  try {
    f.declare(["prompt.send", "prompt.abort"]);
    const port = f.harness.capabilities.prompt!;
    for (const messageID of [undefined, undefined, "caller-owned"]) {
      await port.prompt({
        sessionID: id,
        mode: "normal",
        parts: [],
        messageID,
      });
    }
    const [first, second, explicit] = f.captured.map(({ input }) =>
      (input as { correlation: string }).correlation
    );
    for (const value of [first, second]) {
      assertMatch(value, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    }
    assert(first < second);
    assertEquals(explicit, "caller-owned");
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("a contract session rejection proves absence only when explicitly witnessed", async function testSessionAbsence() {
  let absent = false;
  const f = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    {
      session() {
        return Promise.reject({
          outcome: "rejected",
          code: "session",
          text: "This session is unavailable.",
          facts: { status: 404, ...(absent && { sessionAbsent: true }) },
        });
      },
    },
  );
  await f.harness.core.start(f.sink);
  try {
    assert(
      !isSessionNotFound(
        await assertRejects(() => f.harness.core.getSession(id)),
      ),
    );
    absent = true;
    assert(
      isSessionNotFound(
        await assertRejects(() => f.harness.core.getSession(id)),
      ),
    );
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("the host routes retained keys and hydrates ancestors through scalar reads without a worker", async function testHostedHydration() {
  const missing = "tstv1-missing";
  const foreign = "othv1-foreign";
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "sessions.live": { retainedInventory: true },
    },
    undefined,
    undefined,
    {
      session({ id: key, purpose }) {
        assertEquals(purpose, "hydrate");
        if (key === missing) {
          return Promise.reject({
            outcome: "rejected",
            code: "session",
            text: "Missing session",
            facts: { sessionAbsent: true },
          });
        }
        return Promise.resolve({
          session: key === child
            ? { ...session, id: child, parentID: id }
            : session,
        });
      },
    },
  );
  const { core } = f.harness;
  await core.start({ ...f.sink, retainedSessions: [child, foreign] });
  try {
    assertEquals(f.calls.find(([name]) => name === "start"), [
      "start",
      { environment, settings, retainedSessions: [child] },
    ]);
    await core.hydrate!([child, child, foreign, missing]);
    assertEquals(
      f.calls.filter(([name]) => name === "get"),
      [child, missing, id].map((id) => ["get", { id, purpose: "hydrate" }]),
    );
    assertEquals(
      f.calls.filter(([name]) => name === "upsert").map(([, row]) =>
        (row as { id: string }).id
      ),
      [child, id],
    );
  } finally {
    await core.stop();
  }
});

Deno.test("contract hosting: restore settlement is separately declared", async function testRestoreSettle() {
  const f = maximal(), op = operation();
  await f.harness.core.start(f.sink);
  f.declare(["restore.restore"]);
  assertEquals(f.harness.capabilities.restore!.settle, undefined);
  f.declare(["restore.restore", "restore.settle"]);
  assertEquals(
    (await f.harness.capabilities.restore!.settle!(id, 5, op)).id,
    id,
  );
  assertEquals(f.captured, [{
    name: "restore.settle",
    input: { id, after: 5 },
    signal: op.signal,
  }]);
  await f.harness.core.stop();
});

Deno.test("contract hosting: project preparation checks before effect and preserves expected values", async function testProjectEdit() {
  const f = maximal(), op = operation(), { signal } = new AbortController();
  await f.harness.core.start(f.sink);
  f.declare(["projects.native.read"]);
  assertEquals(f.harness.capabilities.projectEdit, undefined);
  f.declare(["projects.native.read", "projects.native.edit"]);
  const port = f.harness.capabilities.projectEdit!;
  const target = { projectID: "native-project", directory: "/work" };
  const expected = { name: "before" }, patch = { name: "after" };
  await assertRejects(function stale() {
    return port.prepare(target, patch, signal, { name: "wrong" });
  }, OperationFailure);
  const edit = await port.prepare(target, patch, signal, expected);
  assertEquals(
    f.captured.map(function name(call) {
      return call.name;
    }),
    ["projects.native.read", "projects.native.read"],
  );
  assertEquals((await edit(op)).values.name, "after");
  assertEquals(f.captured.at(-1), {
    name: "projects.native.edit",
    input: { workspace, projectID: target.projectID, patch, expected },
    signal: op.signal,
  });
  const beforeBlind = f.captured.length;
  const blind = await port.prepare(target, patch, signal);
  assertEquals(f.captured.length, beforeBlind);
  assertEquals((await blind(op)).values.name, "after");
  assertEquals(f.captured.slice(beforeBlind).map((call) => call.name), [
    "projects.native.edit",
  ]);
  await f.harness.core.stop();
});

Deno.test("contract hosting: creation and marker witness use the same task key", async function testCreateWitness() {
  const f = maximal(), op = operation();
  const { core } = f.harness;
  await core.start(f.sink);
  f.declare(["sessions.create.create"]);
  assertEquals(core.findTaskCreateMarker, undefined);
  f.declare(["sessions.create", "sessions.create.find"]);
  assertEquals(core.reserveSessionID, undefined);
  const made = await core.createSession({
    directory: "/work",
    correlation: { kind: "marker", key: "task-marker" },
  }, op);
  assertEquals(made.id, id);
  assertEquals(made.revert, undefined);
  assertEquals(
    await core.findTaskCreateMarker!("/work", "task-marker", op.signal),
    id,
  );
  assertEquals(f.captured, [
    {
      name: "sessions.create.create",
      input: { workspace, idempotencyKey: "task-marker" },
      signal: op.signal,
    },
    {
      name: "sessions.create.find",
      input: { idempotencyKey: "task-marker", workspace },
      signal: op.signal,
    },
  ]);
  await core.stop();
});

Deno.test("contract hosting: activity provides a declared scalar count", async function testActivity() {
  const f = maximal(), { signal } = new AbortController();
  await f.harness.core.start(f.sink);
  f.declare([]);
  assertEquals(f.harness.activeSessions, undefined);
  f.declare(["activity.activesessions"]);
  assertEquals(await f.harness.activeSessions!(signal), 3);
  assertEquals(f.captured, [{
    name: "activity.activeSessions",
    input: {},
    signal,
  }]);
  await f.harness.core.stop();
});

for (const early of [true, false]) {
  Deno.test(`contract hosting: model lease disposal ${early ? "before" : "after"} completion`, async function testWarm() {
    const f = maximal();
    await f.harness.core.start(f.sink);
    f.declare(["models.warm.warm"]);
    assertEquals(f.harness.warmSelectedModels, undefined);
    f.declare(["models.warm.warm", "models.warm.release"]);
    const stop = f.harness.warmSelectedModels!(id, "/work")!;
    const [warm] = f.captured;
    assertEquals({ name: warm.name, input: warm.input }, {
      name: "models.warm.warm",
      input: { id, workspace },
    });
    if (early) {
      stop();
      assert(warm.signal.aborted);
      assertEquals(f.captured.length, 1);
    }
    f.resolveWarm("lease-token");
    await Promise.resolve();
    await Promise.resolve();
    if (!early) {
      assertEquals(f.captured.length, 1);
      stop();
    }
    stop();
    assert(warm.signal.aborted);
    const [, released] = f.captured;
    assertEquals(f.captured.length, 2);
    assertEquals({ name: released.name, input: released.input }, {
      name: "models.warm.release",
      input: { leaseID: "lease-token" },
    });
    assert(!released.signal.aborted);
    await f.harness.core.stop();
  });
}

Deno.test("host checks before start, holds retained sessions and detaches", async function testHostLifecycle() {
  const { harness, calls, sink } = fixture({ state: "present" });
  await harness.core.start(sink);
  assertEquals(harness.core.version, "42");
  assertEquals(calls, [
    ["check", { environment, settings }],
    ["start", { environment, settings }],
    ["connection", "connected"],
    ["hold", { ids: [id] }],
  ]);
  await harness.core.stop();
  assertEquals(calls.at(-1), ["stop", { intent: "detach" }]);
});

Deno.test("host start binds numbered content and the next start rebinds it", async function testLiveDeliveryBinding() {
  const { harness: { core }, calls, sink, publication } = fixture();
  const event = {
    op: "part.upsert",
    messageID: "reply",
    part: {
      kind: "text",
      id: "text",
      blocks: [],
      synthetic: false,
      source: { kind: "example.text", ref: "ref" },
    },
  } satisfies ContentOp;
  await core.start(sink);
  publication.publish(id, event);
  const first = ["content", id, event, publication.replay.clock(id)];
  assertEquals(calls.at(-1), first);
  await core.stop();

  const next: Parameters<HarnessSink["content"]>[] = [];
  await core.start({
    ...sink,
    content(...args) {
      next.push(args);
    },
  });
  const offset = calls.length;
  publication.publish(id, event);
  assertEquals(calls.slice(offset), []);
  assertEquals(next, [[id, event, publication.replay.clock(id)]]);
  await core.stop();
});

Deno.test("a hosted adapter detaches and checks again when the place epoch changes", async function hostPlaceEpoch() {
  let current: typeof environment | undefined;
  const { harness, calls, sink } = fixture(
    { state: "present" },
    true,
    function place() {
      return current;
    },
  );
  await harness.core.start(sink);
  assertEquals(calls, []);
  current = environment;
  await harness.placeChanged();
  await harness.placeChanged();
  current = { ...environment, epoch: 2 };
  await harness.placeChanged();
  current = undefined;
  await harness.placeChanged();
  assertEquals(
    calls.filter(function lifecycle([name]) {
      return name === "check" || name === "start" || name === "stop";
    }),
    [
      ["check", { environment, settings }],
      ["start", { environment, settings }],
      ["stop", { intent: "detach" }],
      ["check", { environment: { ...environment, epoch: 2 }, settings }],
      ["start", { environment: { ...environment, epoch: 2 }, settings }],
      ["stop", { intent: "detach" }],
    ],
  );
});

Deno.test("host treats absent checks as present but refuses missing and unknown dependencies", async function testDependencyOutcomes() {
  const absent = fixture(undefined, false);
  await absent.harness.core.start(absent.sink);
  assertEquals(absent.calls[0]?.[0], "start");
  assertEquals(absent.harness.capabilities, {});
  await absent.harness.core.stop();
  for (const state of ["missing", "unknown", "example.future"]) {
    const { harness, calls, sink } = fixture({ state, text: "Proof missing" });
    await harness.core.start(sink);
    await harness.core.stop();
    assertEquals(calls, [
      ["check", { environment, settings }],
      ...(state === "missing"
        ? [["connection", "unavailable", {
          code: "dependency-missing",
          text: "Proof missing",
        }]]
        : [["connection", "reconnecting"], ["error", {
          code: "dependency-check-unknown",
          message: "Proof missing",
        }]]),
    ]);
  }
});

Deno.test("host brackets native removal and retains the reported tombstone without a second index removal", async function testHostedRemoval() {
  const events: unknown[][] = [];
  const f = fixture(
    undefined,
    true,
    undefined,
    {
      "sessions.actions": {
        rename: () => Promise.resolve({ session }),
        fork: () => Promise.resolve({ session }),
        compact: () => Promise.resolve({}),
        remove({ id: removed }) {
          events.push(["effect", removed]);
          f.reporter.sessions({
            stream: f.liveStream(),
            upsert: [session],
            remove: [removed],
          });
          return Promise.resolve({});
        },
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      async withRemovalIntent(removed, remove) {
        events.push(["begin", removed]);
        await remove();
        events.push(["confirmed", removed]);
      },
      observeRemoval(removed, metadata) {
        events.push(["observed", removed, metadata?.title]);
      },
      scope() {},
      release() {},
      hydrate() {
        return Promise.resolve();
      },
    },
  );
  await f.harness.core.start(f.sink);
  try {
    await f.harness.capabilities.sessionActions!.remove(id);
    assertEquals(events, [
      ["begin", id],
      ["effect", id],
      ["observed", id, "Example"],
      ["confirmed", id],
    ]);
    f.reporter.sessions({ stream: f.liveStream(), remove: [id] });
    assertEquals(events.length, 4);
    assertEquals(
      f.calls.filter(([kind]) => kind === "remove" || kind === "upsert"),
      [],
    );
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("a placement can stop waiting for the instance worker without starting the adapter", async function testWorkerBootstrapCancellation() {
  const entered = Promise.withResolvers<void>();
  const worker = Promise.withResolvers<void>();
  const f = fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    function startDigest() {
      entered.resolve();
      return worker.promise;
    },
  );
  const start = assertRejects(() => f.harness.core.start(f.sink));
  await entered.promise;
  await f.harness.core.stop();
  await start;
  worker.resolve();
  assertEquals(f.calls.some(([kind]) => kind === "start"), false);
});

Deno.test("the instance reader is parked on detach and replaced once for a new placement", async function testReaderReplacementOnPlacement() {
  const states: unknown[][] = [];
  let place: typeof environment | undefined = environment;
  const f = fixture(
    undefined,
    undefined,
    () => place,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readerStatus(ready, replace) {
        states.push([ready, replace]);
      },
      scope() {},
      release() {},
      hydrate() {
        return Promise.resolve();
      },
    },
    () => Promise.resolve(),
  );
  await f.harness.core.start(f.sink);
  try {
    place = undefined;
    await f.harness.placeChanged();
    place = { ...environment, epoch: environment.epoch + 1 };
    await f.harness.placeChanged();
    assertEquals(states, [[true, undefined], [false, undefined], [true, true]]);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("createReaderHistoryGate defers bootstrapComplete until initial reader scan settles", function testReaderHistoryGate() {
  const events: string[] = [];
  const gate = createReaderHistoryGate({
    historyStarted: () => events.push("historyStarted"),
    bootstrapComplete: () => events.push("bootstrapComplete"),
  });

  // Unmanaged path completes immediately.
  gate.bootstrapped();
  assertEquals(events, ["bootstrapComplete"]);
  events.length = 0;

  // Normal async ordering: begin -> bootstrapped -> initial complete.
  let complete: (() => void) | undefined;
  let unsubscribed = 0;
  gate.begin((listener) => {
    complete = listener;
    return () => {
      unsubscribed++;
    };
  });
  gate.bootstrapped();
  assertEquals(events, ["historyStarted"]);
  complete!();
  assertEquals(events, ["historyStarted", "bootstrapComplete"]);
  assertEquals(unsubscribed, 1);
  events.length = 0;

  // Synchronous completion before bootstrapped still waits for bootstrapped.
  gate.begin((listener) => {
    listener();
    return () => {
      unsubscribed++;
    };
  });
  assertEquals(events, ["historyStarted"]);
  assertEquals(unsubscribed, 2);
  gate.bootstrapped();
  assertEquals(events, ["historyStarted", "bootstrapComplete"]);
  events.length = 0;

  // Disconnect resets pending state and ignores stale completion.
  let stale: (() => void) | undefined;
  gate.begin((listener) => {
    stale = listener;
    return () => {
      unsubscribed++;
    };
  });
  gate.bootstrapped();
  gate.reset();
  stale!();
  assertEquals(events, ["historyStarted"]);
  assertEquals(unsubscribed, 3);
});

Deno.test("host preserves the native session list cursor and only falls back when the reader declines", async function testSessionListReader() {
  const calls: ReaderReadInput[] = [];
  const failure = new Error("Native list failed");
  let mode: "served" | "declined" | "failed" = "served";
  const f = fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readMember(input) {
        calls.push(input);
        if (mode === "failed") return Promise.reject(failure);
        if (mode === "declined") return Promise.resolve({ served: false });
        return Promise.resolve({
          served: true,
          value: {
            items: [{ ...session, title: "Native" }],
            cursor: "older",
            sourceGeneration: "source",
          },
        });
      },
      scope() {},
      release() {},
      hydrate() {
        return Promise.resolve();
      },
    },
  );
  const { core } = f.harness;
  await core.start(f.sink);
  try {
    const input = {
      directory: "/work",
      parentID: null,
      before: "token",
      limit: 7,
    };
    const page = await core.listSessions(input);
    assertEquals([page.items[0].title, page.older, page.generation], [
      "Native",
      "older",
      "source",
    ]);
    assertEquals(calls, [{
      member: "sessions.list",
      input: { workspace, rootsOnly: true, cursor: "token", limit: 7 },
    }]);
    mode = "failed";
    assert(await assertRejects(() => core.listSessions(input)) === failure);
    assertEquals(f.calls.filter(([kind]) => kind === "list"), []);
    mode = "declined";
    assertEquals((await core.listSessions(input)).items[0].title, "Example");
    assertEquals(f.calls.filter(([kind]) => kind === "list").length, 1);
  } finally {
    await core.stop();
  }
});

Deno.test("host converts the required reads and captures the publication during message listing", async function testRequiredReads() {
  const { harness, calls, sink } = fixture();
  const { core } = harness;
  const { signal } = new AbortController();
  await core.start({ ...sink, retainedSessions: [] });
  assertEquals(await core.identities([id, child], signal), [{
    id,
    directory: "/work",
  }, { id: child, directory: "", parentID: id }]);
  assertEquals(calls.at(-1), ["identities", { ids: [id, child] }, signal]);
  const current = await core.getSession(id, signal, "send");
  assertEquals(current.time, {
    created: 1,
    updated: 2,
  });
  assertEquals(current.selection, { agent: "assistant" });
  assertEquals(calls.at(-1), ["get", { id, purpose: "send" }]);
  const list = await core.listSessions({
    directory: "/work",
    parentID: null,
    query: "Exam",
    before: "token",
    limit: 4,
  });
  assertEquals(
    list.items.map(function row(item) {
      return [item.id, item.title];
    }),
    [[id, "Example"]],
  );
  assertEquals(list.older, "next");
  assertEquals(calls.at(-1), ["list", {
    workspace,
    rootsOnly: true,
    query: "Exam",
    cursor: "token",
    limit: 4,
  }]);
  assertEquals((await core.listChildren(id))[0].parentID, id);
  assertEquals(calls.at(-1), ["children", { id }]);
  core.subscriptions(id, 1);
  const page = await core.listMessages(id, {
    before: "a",
    publish: function publish(value) {
      calls.push(["page", value]);
    },
  }, signal);
  assertEquals(page.items[0].id, "history");
  assertEquals(page.older, "back");
  assertEquals(page.from.seq, 0);
  assertEquals(page.clock.seq, 1);
  assertEquals(page.catchup.length, 1);
  assertEquals(
    core.resumeTranscript?.(id, { clock: page.from, version: page.version })
      ?.events,
    page.catchup,
  );
  assertEquals(calls.at(-1), ["page", page]);
  core.subscriptions(id, 0);
  assertEquals(calls.at(-1), ["release", { ids: [id] }]);
  await core.stop();
});

for (const cause of ["edit", "later edit", "tail"] as const) {
  Deno.test(`a hosted page in flight joins an edit but retires on a tail invalidation (${cause})`, async function testPageInvalidation() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pointEntered = Promise.withResolvers<void>();
    const pointRelease = Promise.withResolvers<void>();
    const old: MessageFact = {
      id: "edited-reply",
      role: "assistant",
      time: { created: 1, completed: 2 },
      terminal: true,
      parts: [
        { id: "body", kind: "text", text: "Old body" },
        { id: "removed", kind: "text", text: "Removed part" },
      ],
    };
    const replacement: MessageFact = {
      ...old,
      parts: [{ id: "body", kind: "text", text: "Edited body" }],
    };
    let repairReads = 0;
    const {
      harness: { core },
      calls,
      publication,
      reporter,
      liveStream,
      sink,
    } = fixture(
      undefined,
      true,
      environment,
      undefined,
      undefined,
      async function listBodies() {
        const items = structuredClone([old]);
        entered.resolve();
        await release.promise;
        return { items };
      },
      {
        message: async function getMessage(key) {
          assertEquals(key, { id, messageID: old.id });
          repairReads++;
          if (cause === "later edit" && repairReads === 1) {
            pointEntered.resolve();
            await pointRelease.promise;
            return { message: old };
          }
          return { message: replacement };
        },
      },
    );
    await core.start(sink);
    let reading: Promise<MessagePage> | undefined;
    try {
      core.subscriptions(id, 1);
      const scope = { stream: liveStream(), session: id };
      reporter.transcript({ ...scope, snapshot: { messages: [old] } });
      const version = publication.replay.version(id);
      const from = publication.replay.clock(id);
      const pageRead = core.listMessages(id, {});
      reading = pageRead;
      await entered.promise;
      const kind = cause === "tail" ? "tail" : "edit";
      reporter.transcript({ ...scope, invalid: { kind, from: old.id } });
      release.resolve();
      const invalidations = calls.filter(function invalidation([name]) {
        return name === "invalidate";
      });
      if (kind === "tail") {
        await assertRejects(() => pageRead, DOMException);
        assertEquals(invalidations.length, 1);
        assertEquals(repairReads, 0);
      } else {
        assertEquals(
          invalidations,
          [],
          "A targeted edit must not retire the read",
        );
        if (cause === "later edit") {
          await Promise.race([pointEntered.promise, pageRead]);
          assertEquals(repairReads, 1);
          reporter.transcript({ ...scope, invalid: { kind, from: old.id } });
          reporter.transcript({
            ...scope,
            invalid: { kind, from: "off-page" },
          });
          pointRelease.resolve();
        }
        const page = await pageRead;
        assertEquals(page.version, version);
        assertEquals(page.from, from);
        assertEquals(page.clock.epoch, from.epoch);
        assertEquals(repairReads, cause === "later edit" ? 2 : 1);
        const edits = page.catchup.filter(function replacement({ event }) {
          return event.op === "message.upsert" && event.message.id === old.id;
        });
        assertEquals(edits.length, 1, "Do not publish a superseded point read");
        const [edit] = edits;
        assert(edit?.event.op === "message.upsert");
        assert(edit.clock.seq > from.seq);
        assertEquals(edit.event.message.parts.map(({ id }) => id), ["body"]);
        assert(
          JSON.stringify(edit.event.message.parts).includes("Edited body"),
        );
        assertEquals(page.items[0].parts, edit.event.message.parts);
        assertEquals(
          reduceMessage(page.items[0], edit.event)?.parts.map(({ id }) => id),
          ["body"],
        );
      }
      assertEquals(calls.filter(([name]) => name === "messages").length, 1);
    } finally {
      release.resolve();
      pointRelease.resolve();
      await reading?.catch(function ignoreExpectedFailure() {});
      await core.stop();
    }
  });
}

Deno.test("host maps prompt, permissions, model and agent lists, creation and subscription calls", async function testCapabilities() {
  const { harness, calls, sink, setSend } = fixture();
  const { core, capabilities } = harness;
  await core.start(sink);
  const operation: OperationContext = {
    signal: new AbortController().signal,
    key: { clientID: "client", key: "intent-key", window: "window" },
    beforeEffect() {
      calls.push(["fence"]);
      return Promise.resolve();
    },
    checkpoint(kind, data) {
      calls.push(["checkpoint", kind, data]);
      return Promise.resolve();
    },
    progress(value) {
      calls.push(["progress", value]);
    },
    wait(ready) {
      calls.push(["wait"]);
      return ready;
    },
  };
  const input = {
    sessionID: id,
    messageID: "c",
    mode: "normal" as const,
    parts: [{ kind: "text" as const, text: "Hi" }],
  };
  assertEquals(await capabilities.prompt!.prompt(input, operation), {
    messageID: "native",
    state: "accepted",
  });
  assertEquals(
    calls.slice(-6).map(function label(value) {
      return value[0];
    }),
    ["send", "fence", "progress", "wait", "checkpoint", "intent"],
  );
  assertEquals(calls.at(-2), ["checkpoint", "contract.checkpoint", {
    kind: "contract.checkpoint",
    value: { kind: "vendor.step", data: { result: "yielded" } },
  }]);
  assertEquals(calls.at(-1), ["intent", "intent-key"]);
  setSend("busy");
  assertEquals(await capabilities.prompt!.prompt(input), {
    state: "blocked",
    blocker: "native-busy",
    messageID: "c",
  });
  setSend("future");
  await assertRejects(function unknown() {
    return capabilities.prompt!.prompt(input);
  }, OperationFailure);
  setSend("auth");
  const error = await assertRejects(function signedOut() {
    return capabilities.prompt!.prompt(input);
  }, OperationFailure);
  assertEquals(error.code, "provider-auth");
  await capabilities.prompt!.abort(id, operation);
  assertEquals(calls.at(-1), ["abort", { id }]);
  const [request] = await capabilities.permissions!.listPermissions(id);
  assertEquals(request.options, [{
    id: "option",
    label: "Choice",
    kind: "example.choice",
  }]);
  await capabilities.permissions!.replyPermission({
    sessionID: id,
    requestID: request.id,
    optionId: "option",
    message: "exact",
  });
  assertEquals(calls.at(-1), ["reply", {
    requestID: "request",
    ownerSessionID: id,
    optionId: "option",
    note: "exact",
  }]);
  const models = await capabilities.models!.listModels(id);
  assertEquals(models.default, { model: "m", provider: "p" });
  assertEquals(models.providers[0].models[0].status, "beta");
  assertEquals(
    (await capabilities.agents!.listAgents(id, true, operation.signal))[0]
      .model,
    { model: "m", provider: "" },
  );
  assertEquals(calls.at(-1), ["agents", { id }, operation.signal]);
  assert(
    (await core.createSession({
      directory: "/work",
      title: "Title",
      parentID: child,
    }, operation)).id === id,
  );
  assertEquals(calls.at(-1), ["create", {
    workspace,
    parentID: child,
    title: "Title",
    idempotencyKey: '["client","intent-key"]',
  }]);
  await core.stop();
});

Deno.test("unscoped snapshotMessages succeeds with catchup when seq advances on same version and epoch", async function testUnscopedSnapshotSeqAdvance() {
  const f = fixture(undefined, true, environment, {
    "messages.snapshot": {
      snapshot() {
        // Advance seq via a live part update while snapshot is in flight.
        f.reporter.transcript({
          stream: f.liveStream(),
          session: id,
          upsert: {
            parts: [{
              message: "record",
              part: { id: "p1", kind: "text", text: "live update" },
            }],
          },
        });
        return Promise.resolve({
          items: [{
            id: "record",
            role: "assistant",
            time: { created: 1 },
            parts: [{ id: "p1", kind: "text", text: "old" }],
          }],
          page: { session },
        });
      },
    },
  });
  await f.harness.core.start(f.sink);
  try {
    const liveStream = f.liveStream();
    f.harness.core.subscriptions(id, 1);
    f.reporter.transcript({
      stream: liveStream,
      session: id,
      snapshot: {
        messages: [{
          id: "record",
          role: "assistant",
          time: { created: 1 },
          parts: [{ id: "p1", kind: "text", text: "old" }],
        }],
      },
    });
    const page = await f.harness.core.snapshotMessages!(id, {});
    assertEquals(page.items.map((m) => m.id), ["record"]);
    assert(page.clock.seq > page.from.seq);
    assert(page.catchup.length > 0);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("reportedPageRead keeps already-published body page when scalar enrichment fails", async function testScalarFailureAfterPublish() {
  const published = Promise.withResolvers<void>();
  const { harness, sink } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function list() {
      return Promise.resolve({
        items: [{
          id: "reply",
          role: "assistant" as const,
          time: { created: 1 },
          parts: [{ id: "p", kind: "text" as const, text: "body" }],
        }],
        page: { session },
        scalarWitness: "failing-scalars",
      });
    },
    {
      scalars() {
        return Promise.reject(new Error("scalar backend failed"));
      },
    },
  );
  await harness.core.start(sink);
  try {
    const page = await harness.core.listMessages(id, {
      publish() {
        published.resolve();
      },
    });
    await published.promise;
    assertEquals(page.items.map((row) => row.id), ["reply"]);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("unsupported revert prompt mode does not fail session reads or mutations while explicit history replay rejects", async function testUnsupportedRevertPrompt() {
  const unsupportedPrompt = {
    input: "hi",
    time: 1,
    mode: "future" as const,
    parts: [],
  };
  const revertedSession = {
    ...session,
    revert: {
      boundaryID: "m1",
      messageIDs: ["m1"],
      files: [],
      prompt: unsupportedPrompt,
    },
  };
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        start() {
          report.status({
            capabilities: [
              "sessions.actions.rename",
              "sessions.actions.remove",
              "sessions.actions.fork",
              "sessions.actions.compact",
              "history.entry",
              "history.list",
              "history.attachment",
              "history.attachments",
            ],
          });
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.resolve({ session: revertedSession }),
          identities: () => Promise.resolve({ items: [] }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
        capabilities: {
          "sessions.actions": {
            rename: () => Promise.resolve({ session: revertedSession }),
            remove: () => Promise.resolve({}),
            fork: () => Promise.resolve({ session: revertedSession }),
            compact: () => Promise.resolve({}),
          },
          history: {
            entry: () => Promise.resolve({ entry: unsupportedPrompt }),
            list: () => Promise.resolve({ items: [unsupportedPrompt] }),
            attachment: () =>
              Promise.resolve({
                attachment: { name: "a", mime: "text/plain", dataBase64: "" },
              }),
            attachments: () => Promise.resolve({ items: [] }),
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment,
    settings,
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  try {
    await harness.core.start({
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert() {},
    });
    const read = await harness.core.getSession(id);
    assertEquals(read.revert?.boundaryID, "m1");
    assertEquals(read.revert?.prompt, undefined);
    const page = await harness.core.listMessages(id, {});
    assertEquals(page.session.revert?.boundaryID, "m1");
    const renamed = await harness.capabilities.sessionActions!.rename(
      id,
      "Renamed",
    );
    assertEquals(renamed.revert?.boundaryID, "m1");
    assertEquals(renamed.revert?.prompt, undefined);
    const err = await assertRejects(
      () => harness.capabilities.history!.entry(id, "m1"),
      HarnessError,
    );
    assertEquals(err.code, "unsupported");
  } finally {
    await harness.core.stop();
  }
});

Deno.test("cancelling the first permission pull caller does not abort or suppress a live second caller", async function testSharedPermissionPullCancellation() {
  const index = new IndexStore();
  const deferred = Promise.withResolvers<{
    items: readonly { id: string; kind: "permission" }[];
  }>();
  let listCalls = 0;
  let observedSignal: AbortSignal | undefined;
  let reportPort!: ReportPort;
  let stream!: string;
  const harness = hostContractAdapter({
    adapter(report) {
      reportPort = report;
      return {
        start() {
          report.status({
            capabilities: ["permissions.list", "permissions.reply"],
          });
          stream = report.open({}).stream;
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.resolve({ session }),
          identities: () => Promise.resolve({ items: [] }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
        capabilities: {
          permissions: {
            list(_input, call) {
              listCalls++;
              observedSignal = call.signal;
              return new Promise((resolve, reject) => {
                call.signal.addEventListener(
                  "abort",
                  () => reject(call.signal.reason),
                  { once: true },
                );
                deferred.promise.then(resolve, reject);
              });
            },
            reply: () => Promise.resolve({}),
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment,
    settings,
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  try {
    await harness.core.start({
      index,
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert: (row) => index.upsertMetadata(row),
    });
    reportPort.sessions({ stream, upsert: [session] });
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const first = harness.capabilities.permissions!.listPermissions(
      id,
      controllerA.signal,
    );
    const second = harness.capabilities.permissions!.listPermissions(
      id,
      controllerB.signal,
    );
    assertEquals(listCalls, 1);
    controllerA.abort(new Error("caller A cancelled"));
    await assertRejects(() => first);
    assertEquals(observedSignal?.aborted, false);
    deferred.resolve({ items: [{ id: "per_live", kind: "permission" }] });
    const rows = await second;
    assertEquals(rows.map((row) => row.id), ["per_live"]);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("legacyCapabilitiesFor invalidates cache when prompt.delivery values change and reuses when unchanged", async function testPromptDeliveryCacheInvalidation() {
  const delivery: { queue: "native" | "after-idle" } = { queue: "native" };
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        start() {
          report.status({
            capabilities: ["prompt.send", "prompt.abort", "prompt.delivery"],
          });
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.resolve({ session }),
          identities: () => Promise.resolve({ items: [] }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
        capabilities: {
          prompt: {
            send: ({ correlation }) =>
              Promise.resolve({ correlation, state: "accepted" }),
            abort: () => Promise.resolve({}),
          },
          "prompt.delivery": delivery,
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment,
    settings,
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  try {
    await harness.core.start({
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert() {},
    });
    const first = harness.capabilities;
    const second = harness.capabilities;
    assertEquals(first, second);
    assertEquals(first.prompt?.delivery?.queue, "native");
    delivery.queue = "after-idle";
    const third = harness.capabilities;
    assert(third !== first);
    assertEquals(third.prompt?.delivery?.queue, "after-idle");
    assertEquals(harness.capabilities, third);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("prompt port remains available when prompt.send is declared without prompt.abort", async function testPromptWithoutAbort() {
  let abortCalls = 0;
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        start() {
          report.status({ capabilities: ["prompt.send"] });
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.resolve({ session }),
          identities: () => Promise.resolve({ items: [] }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
        capabilities: {
          prompt: {
            send: ({ correlation }) =>
              Promise.resolve({ correlation, state: "accepted" }),
            abort() {
              abortCalls++;
              return Promise.resolve({});
            },
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment,
    settings,
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  try {
    await harness.core.start({
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert() {},
    });
    const prompt = harness.capabilities.prompt;
    assert(prompt);
    assertEquals(
      await prompt.prompt({
        sessionID: id,
        messageID: "c1",
        mode: "normal",
        parts: [{ kind: "text", text: "Hi" }],
      }),
      { messageID: "c1", state: "accepted" },
    );
    const err = await assertRejects(() => prompt.abort(id), HarnessError);
    assertEquals(err.code, "unsupported");
    assertEquals(err.message, "Interrupt is not offered");
    assertEquals(abortCalls, 0);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("declaredMembers and host capabilities discover non-enumerable class prototype methods", async function testClassPrototypeCapabilities() {
  class ClassFiles {
    find({ query }: { id: SessionID; query: string }) {
      return Promise.resolve({ items: [{ path: query, directory: false }] });
    }
  }
  const files = new ClassFiles();
  assertEquals(
    declaredMembers({ files }, new Set(["files.find"])),
    ["files.find"],
  );
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        start() {
          report.status({ capabilities: ["files.find"] });
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.resolve({ session }),
          identities: () => Promise.resolve({ items: [] }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
        capabilities: { files },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment,
    settings,
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  try {
    await harness.core.start({
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert() {},
    });
    assert(harness.capabilities.files);
    assertEquals(
      await harness.capabilities.files.findFiles(id, "src/app.ts"),
      [{ path: "src/app.ts", directory: false }],
    );
  } finally {
    await harness.core.stop();
  }
});

Deno.test("in-flight reader-backed history.entry falls back when reader generation is replaced", async function testReaderReplaceFallback() {
  const reading = Promise.withResolvers<void>();
  const never = Promise.withResolvers<{ served: false }>();
  let fallbackCalls = 0;
  let triggerSourceChanged: (() => void) | undefined;
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "index.background": {
        setup: () => Promise.resolve({ setup: null }),
        reads: ["history.entry"],
      },
      history: {
        entry() {
          fallbackCalls++;
          return Promise.resolve({
            entry: {
              input: "fallback-text",
              time: 5,
              mode: "normal",
              parts: [],
            },
          });
        },
        list: () => Promise.resolve({ items: [] }),
        attachment: () =>
          Promise.resolve({
            attachment: { name: "a", mime: "text/plain", dataBase64: "" },
          }),
        attachments: () => Promise.resolve({ items: [] }),
      },
    },
    undefined,
    undefined,
    undefined,
    {
      spawn({ sourceChanged }) {
        triggerSourceChanged = sourceChanged;
        return {
          read(_input, signal) {
            reading.resolve();
            return new Promise((resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
              never.promise.then(resolve, reject);
            });
          },
          close: () => Promise.resolve(),
          terminate() {},
        };
      },
      report() {},
    },
  );
  try {
    await f.harness.core.start(f.sink);
    const history = f.harness.capabilities.history!;
    const controller = new AbortController();
    const pending = history.entry(id, "m1", controller.signal);
    await reading.promise;
    triggerSourceChanged!();
    const entry = await pending;
    assertEquals(entry?.input, "fallback-text");
    assertEquals(fallbackCalls, 1);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("native live demand reconciles and retries after failed hold or release", async function testLiveDemandRetry() {
  let holdAttempts = 0;
  let releaseAttempts = 0;
  const f = fixture(undefined, true, environment, {
    "sessions.live": {
      hold() {
        holdAttempts++;
        if (holdAttempts === 1) {
          return Promise.reject(new Error("transient hold failure"));
        }
        return Promise.resolve({});
      },
      release() {
        releaseAttempts++;
        if (releaseAttempts === 1) {
          return Promise.reject(new Error("transient release failure"));
        }
        return Promise.resolve({});
      },
    },
  });
  try {
    await f.harness.core.start({ ...f.sink, retainedSessions: [] });
    f.declare(["sessions.live.hold", "sessions.live.release"]);
    f.harness.core.subscriptions(id, 1);
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(holdAttempts, 1);
    // Failed hold must not block a subsequent hold attempt.
    f.harness.core.subscriptions(id, 1);
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(holdAttempts, 2);
    // Successful hold still deduplicates repeated positive demand.
    f.harness.core.subscriptions(id, 2);
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(holdAttempts, 2);
    // Failed release must not block a subsequent release attempt.
    f.harness.core.subscriptions(id, 0);
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(releaseAttempts, 1);
    f.harness.core.subscriptions(id, 0);
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(releaseAttempts, 2);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("stop and start with a new sink routes connection and session reports to the new sink", async function testRestartNewSink() {
  const f = fixture();
  const sinkACalls: string[] = [];
  const sinkBCalls: string[] = [];
  const sinkA: HarnessSink = {
    ...f.sink,
    connection(state) {
      sinkACalls.push(`connection:${state}`);
    },
    indexUpsert(row) {
      sinkACalls.push(`upsert:${row.id}`);
    },
  };
  const sinkB: HarnessSink = {
    ...f.sink,
    connection(state) {
      sinkBCalls.push(`connection:${state}`);
    },
    indexUpsert(row) {
      sinkBCalls.push(`upsert:${row.id}`);
    },
  };
  try {
    await f.harness.core.start(sinkA);
    await f.harness.core.stop();
    sinkACalls.length = 0;
    await f.harness.core.start(sinkB);
    f.reporter.status({ state: "connected" });
    const stream = f.liveStream();
    f.reporter.sessions({ stream, upsert: [session] });
    assertEquals(sinkACalls, []);
    assert(sinkBCalls.includes("connection:connected"));
    assert(sinkBCalls.includes(`upsert:${id}`));
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("hosted directory catalog processes changes queued while an earlier pull rejects", async function testCatalogDirtyDuringFailedPull() {
  let pulls = 0;
  const secondPull = Promise.withResolvers<{
    paths: { style: "posix"; separator: "/" };
    values: {
      agents: {
        state: "ready";
        value: {
          id: string;
          name: string;
          primary: boolean;
          mention: boolean;
        }[];
      };
    };
  }>();
  const delivered: string[] = [];
  const done = Promise.withResolvers<void>();
  const f = fixture(undefined, true, environment, {
    "catalogs.directory": {
      watch() {
        pulls++;
        if (pulls === 1) {
          return Promise.resolve({
            paths: { style: "posix", separator: "/" },
            values: {
              agents: {
                state: "ready",
                value: [{ id: "a", name: "v1", primary: true, mention: false }],
              },
            },
          });
        }
        if (pulls === 2) {
          return secondPull.promise;
        }
        return Promise.resolve({
          paths: { style: "posix", separator: "/" },
          values: {
            agents: {
              state: "ready",
              value: [{ id: "a", name: "v3", primary: true, mention: false }],
            },
          },
        });
      },
      demand: () => Promise.resolve({}),
      refresh: () => Promise.resolve({}),
    },
  });
  const abort = new AbortController();
  try {
    await f.harness.core.start(f.sink);
    f.declare([
      "catalogs.directory.watch",
      "catalogs.directory.demand",
      "catalogs.directory.refresh",
    ]);
    const watch = await f.harness.capabilities.catalogs!.watch(
      "/work",
      (value) => {
        const name = value.values.agents?.value?.[0]?.name ?? "";
        delivered.push(name);
        if (name === "v3") done.resolve();
      },
      abort.signal,
    );
    assertEquals(watch.values.agents?.value?.[0]?.name, "v1");
    // Notification #1 starts pull #2.
    f.reporter.status({ changed: ["catalogs.directory"] });
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(pulls, 2);
    // Notification #2 arrives while pull #2 is pending; then pull #2 rejects.
    f.reporter.status({ changed: ["catalogs.directory"] });
    secondPull.reject(new Error("transient catalog read failure"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        done.promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("queued catalog update never ran")),
            200,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    assertEquals(pulls, 3);
    assertEquals(delivered, ["v3"]);
  } finally {
    abort.abort();
    await f.harness.core.stop();
  }
});

Deno.test("placeChanged rechecks current placement after detach so stale B is not started", async function testPlaceChangedRechecksAfterDetach() {
  let place = { id: "A", epoch: 1, facets: {} };
  const stopGate = Promise.withResolvers<void>();
  const startedPlaces: string[] = [];
  const publication = new TranscriptPublication({
    replayops: 30,
    replaybytes: 30000,
  });
  const hosted = hostContractAdapter({
    registration: {
      kind: "fixture",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment: () => place,
    settings: {},
    publication,
    adapter(report) {
      return {
        start(input) {
          startedPlaces.push(input.environment.id);
          report.status({ state: "connected" });
          return Promise.resolve({});
        },
        async stop() {
          await stopGate.promise;
          return {};
        },
        retire: () => Promise.resolve({}),
        sessions: {
          identities: () => Promise.resolve({ items: [] }),
          get: () => Promise.resolve({ session }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
      };
    },
    bridgeDeps: {
      now: () => 1,
      diagnostic() {},
      recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    },
  });
  const noopSink: HarnessSink = {
    connection() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    content() {},
    bootstrapComplete() {},
    invalidate() {},
  };
  await hosted.core.start(noopSink);
  assertEquals(startedPlaces, ["A"]);
  // Switch to B while A's stop() is blocked.
  place = { id: "B", epoch: 2, facets: {} };
  const first = hosted.placeChanged();
  await Promise.resolve();
  // While A is detaching, placement advances to C.
  place = { id: "C", epoch: 3, facets: {} };
  const second = hosted.placeChanged();
  stopGate.resolve();
  await Promise.all([first, second]);
  assertEquals(startedPlaces, ["A", "C"]);
  await hosted.core.stop();
  publication.stop();
});

Deno.test("createSession preserves OperationFailure rejected outcome for params rejections", async function testCreateSessionPreservesRejectedOutcome() {
  const f = fixture(undefined, true, environment, {
    "sessions.create": {
      create() {
        return Promise.reject({
          outcome: "rejected",
          code: "params",
          text: "Invalid directory",
          facts: { status: 400 },
        });
      },
    },
  });
  await f.harness.core.start(f.sink);
  try {
    const error = await assertRejects(
      () => f.harness.core.createSession({ directory: "/bad" }),
    );
    assert(error instanceof OperationFailure);
    assertEquals(error.outcome, "rejected");
    assertEquals(error.code, "params");
    assertEquals(error.facts?.reason, "Invalid directory");
    assertEquals(error.facts?.status, 400);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("hostedProviders allows external terminal sign-in for registered tool routes and hides unlaunchable signIn", async function testHostedExternalSignIn() {
  const launches: string[] = [];
  const toolSpec = {
    command: "fixture-cli",
    args: ["auth", "login"],
  };
  const baseProviders = {
    list() {
      return Promise.resolve({
        items: [{
          id: "fixture-agent",
          name: "Fixture",
          methods: [{
            kind: "external" as const,
            id: "fixture-login",
            label: "Fixture CLI",
            source: {
              description: "Uses Fixture CLI",
              state: "sign-in-needed" as const,
              signIn: true,
              signOut: true,
              toolID: "fixture-tool",
              account: { email: " user@example.test ", org: "\u0000bad" },
            },
          }],
          connections: [{
            kind: "credential" as const,
            id: "test-connection",
            label: "Fixture account",
            method: "oauth",
            needsAuth: false,
            account: { plan: " Pro ", token: "private" },
          }],
        }],
      });
    },
    start() {
      throw new Error(
        "external signIn must not invoke adapter providers.start",
      );
    },
    attempt: () => Promise.resolve({ state: "pending" as const }),
    complete: () => Promise.resolve({}),
    cancel: () => Promise.resolve({}),
    account: () => Promise.resolve({}),
  };
  // Without host tools, signIn must NOT be advertised.
  const withoutTools = fixture(undefined, true, environment, {
    providers: baseProviders,
  });
  await withoutTools.harness.core.start(withoutTools.sink);
  try {
    const listed = await withoutTools.harness.capabilities.providers!.list({});
    const method = listed[0].methods[0];
    assert(method.kind === "external");
    assertEquals(method.source?.signIn, undefined);
    assertEquals(method.source?.signOut, undefined);
    assertEquals(method.source?.account, { email: "user@example.test" });
    const [connection] = listed[0].connections;
    assert(connection.kind === "credential");
    assertEquals(connection.account, { plan: "Pro" });
  } finally {
    await withoutTools.harness.core.stop();
  }
  // With host tools, signIn is advertised, signIn() returns launch, and start() returns null.
  const pub = new TranscriptPublication({ replayops: 30, replaybytes: 30000 });
  const withTools = hostContractAdapter({
    registration: {
      kind: "fixture",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment,
    settings: {},
    publication: pub,
    externalTools: {
      list: () => [],
      launch(toolID: string) {
        launches.push(toolID);
        return toolSpec as never;
      },
      refresh: () => undefined,
      signOut: () => Promise.resolve(),
      snapshot: () => undefined,
    } as never,
    adapter(report) {
      return {
        start() {
          report.status({ state: "connected" });
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          identities: () => Promise.resolve({ items: [] }),
          get: () => Promise.resolve({ session }),
          list: () => Promise.resolve({ items: [] }),
          children: () => Promise.resolve({ items: [] }),
        },
        messages: {
          list: () => Promise.resolve({ items: [] }),
        },
        capabilities: {
          providers: baseProviders,
        },
      };
    },
    bridgeDeps: {
      now: () => 1,
      diagnostic() {},
      recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    },
  });
  await withTools.core.start({
    connection() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    content() {},
    bootstrapComplete() {},
    invalidate() {},
  });
  try {
    const listed = await withTools.capabilities.providers!.list({});
    const method = listed[0].methods[0];
    assert(method.kind === "external");
    assertEquals(method.source?.signIn, true);
    assertEquals(method.source?.signOut, true);
    const input = {
      integrationID: "fixture-agent",
      kind: "external" as const,
      methodID: "fixture-login",
      signIn: true as const,
    };
    assertEquals(
      withTools.capabilities.providers!.signIn?.(input),
      toolSpec as never,
    );
    assertEquals(launches, ["fixture-tool"]);
    assertEquals(
      await withTools.capabilities.providers!.start(input),
      null,
    );
  } finally {
    await withTools.core.stop();
    pub.stop();
  }
});

Deno.test("reconnecting with readerSetupChanged resets reader instead of marking ready before reconnect", async function testReconnectingReaderSetupChanged() {
  const states: Array<[boolean, boolean | undefined]> = [];
  let initialCompleteListener: (() => void) | undefined;
  let bootstrapCalls = 0;
  const f = fixture(
    undefined,
    undefined,
    () => environment,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readerStatus(ready, replace) {
        states.push([ready, replace]);
      },
      observeReaderInitialComplete(listener) {
        initialCompleteListener = listener;
        return () => {
          if (initialCompleteListener === listener) {
            initialCompleteListener = undefined;
          }
        };
      },
      scope() {},
      release() {},
      hydrate() {
        return Promise.resolve();
      },
    },
    () => Promise.resolve(),
  );
  const sinkWithBootstrap: HarnessSink = {
    ...f.sink,
    bootstrapComplete() {
      bootstrapCalls++;
      f.sink.bootstrapComplete();
    },
  };
  await f.harness.core.start(sinkWithBootstrap);
  try {
    // Initial connection starts and completes reader history.
    initialCompleteListener?.();
    assertEquals(states, [[true, undefined]]);

    // Reconnecting with readerSetupChanged must disconnect and defer replace
    // until connected, rather than marking reader ready while reconnecting.
    f.reporter.status({ state: "reconnecting", readerSetupChanged: true });
    assertEquals(states, [[true, undefined], [false, undefined]]);

    // Subsequent connected applies the deferred replacement and settles once
    // both session snapshot and reader.initial.complete arrive.
    const nextStream = f.reporter.open({}).stream;
    const before = bootstrapCalls;
    f.reporter.status({ state: "connected" });
    f.reporter.sessions({
      stream: nextStream,
      bootstrapped: true,
    });
    assertEquals(states, [[true, undefined], [false, undefined], [true, true]]);
    assertEquals(bootstrapCalls, before);
    initialCompleteListener?.();
    assertEquals(bootstrapCalls, before + 1);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("hosted metadata-only hydrations pass { turns: false } at startup and core.hydrate", async () => {
  const calls: {
    ids: readonly string[];
    retained?: boolean;
    options?: { turns?: boolean };
  }[] = [];
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "sessions.live": {
        retainedInventory: true,
        outcomes() {
          return Promise.resolve({ items: [] });
        },
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      scope() {},
      release() {},
      hydrate(ids, _signal, retained, options) {
        calls.push({ ids: [...ids], retained, options });
        return Promise.resolve();
      },
    },
    () => Promise.resolve(),
  );
  try {
    await f.harness.core.start({
      ...f.sink,
      retainedSessions: [id],
    });
    assertEquals(calls.length, 1);
    assertEquals(calls[0], {
      ids: [id],
      retained: true,
      options: { turns: false },
    });

    await f.harness.core.hydrate!([child]);
    assertEquals(calls.length, 2);
    assertEquals(calls[1], {
      ids: [child],
      retained: false,
      options: { turns: false },
    });
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("core.hydrate routes default background through digest and interactive directly via ingestHydrated plus uncovered request pulls", async () => {
  const digestCalls: string[][] = [];
  const getCalls: { id: string; purpose?: string }[] = [];
  const pulledPermissions: string[] = [];
  const pulledQuestions: string[] = [];
  const pulledForms: string[] = [];
  const parentID = id;
  const childID = child;
  const index = new IndexStore();
  let neverResolveDigest = false;

  const adapterSessions = new Map<string, SessionFact>([
    [
      parentID,
      {
        id: parentID,
        workspace: { kind: "directory", path: "/repo" },
        nativeProject: "proj",
        title: "Parent",
        created: 1,
        updated: 20,
        activityAuthority: "current",
        activity: { session: parentID, state: "idle" },
      },
    ],
    [
      childID,
      {
        id: childID,
        parentID,
        workspace: { kind: "directory", path: "/repo" },
        nativeProject: "proj",
        title: "Child",
        created: 2,
        updated: 25,
        activityAuthority: "current",
        activity: { session: childID, state: "idle" },
      },
    ],
  ]);

  const f = fixture(
    undefined,
    true,
    environment,
    {
      permissions: {
        list({ id: target }) {
          pulledPermissions.push(target);
          return Promise.resolve({ items: [] });
        },
        reply() {
          return Promise.resolve({});
        },
      },
      questions: {
        list({ id: target }) {
          pulledQuestions.push(target);
          return Promise.resolve({ items: [] });
        },
        answer() {
          return Promise.resolve({});
        },
      },
      forms: {
        list({ id: target }) {
          if (target) pulledForms.push(target);
          return Promise.resolve({ items: [] });
        },
        reply() {
          return Promise.resolve({});
        },
        cancel() {
          return Promise.resolve({});
        },
      },
    },
    undefined,
    undefined,
    {
      session({ id: target, purpose }) {
        getCalls.push({ id: target, purpose });
        const session = adapterSessions.get(target);
        if (!session) throw new Error(`missing ${target}`);
        return Promise.resolve({ session });
      },
    },
    undefined,
    {
      scope() {},
      release() {},
      hydrate(ids) {
        digestCalls.push([...ids]);
        return neverResolveDigest ? new Promise(() => {}) : Promise.resolve();
      },
    },
    () => Promise.resolve(),
  );

  try {
    await f.harness.core.start({
      ...f.sink,
      index,
      indexUpsert(row) {
        index.upsertMetadata(row);
      },
      indexReset(rows) {
        index.resetMetadata(rows);
      },
      indexRemove(key) {
        index.remove(key);
      },
    });
    // Declare permissions.list, questions.list, forms.list (non-feed).
    f.reporter.status({
      state: "connected",
      capabilities: [
        "permissions.list",
        "questions.list",
        "forms.list",
      ],
    });

    // 1. Default ("background") still routes through options.digest.hydrate.
    await f.harness.core.hydrate!([parentID]);
    assertEquals(digestCalls, [[parentID]]);
    assertEquals(getCalls, []);

    // 2. Seed parent + child in index so parent has an uncovered descendant, then
    // wedge options.digest.hydrate and run interactive hydrate on parentID.
    neverResolveDigest = true;
    index.upsertMetadata({
      id: parentID,
      title: "Parent",
      directory: "/repo",
      projectID: "proj",
      timeCreated: 1,
      timeUpdated: 10,
      archived: false,
      status: "idle",
      activityAuthority: "stale",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    index.upsertMetadata({
      id: childID,
      parentID,
      title: "Child",
      directory: "/repo",
      projectID: "proj",
      timeCreated: 2,
      timeUpdated: 10,
      archived: false,
      status: "idle",
      activityAuthority: "stale",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });

    await f.harness.core.hydrate!([parentID], undefined, {
      priority: "interactive",
    });
    assertEquals(
      digestCalls.length,
      1,
      "interactive hydrate must bypass digest worker",
    );
    assertEquals(getCalls, [{ id: parentID, purpose: "hydrate" }]);
    // Pulls cover BOTH parentID AND uncovered descendant childID for all 3 non-feed kinds!
    assertEquals(pulledPermissions.sort(), [parentID, childID].sort());
    assertEquals(pulledQuestions.sort(), [parentID, childID].sort());
    assertEquals(pulledForms.sort(), [parentID, childID].sort());
    assertEquals(index.getMetadata(parentID)?.activityAuthority, "current");

    // 3. When a kind declares *.feed, interactive hydrate skips pulling that kind.
    pulledPermissions.length = 0;
    pulledQuestions.length = 0;
    pulledForms.length = 0;
    const feedSession = "tstv1-feed-session" as SessionID;
    adapterSessions.set(feedSession, {
      id: feedSession,
      workspace: { kind: "directory", path: "/repo" },
      nativeProject: "proj",
      title: "Feed session",
      created: 3,
      updated: 30,
      activityAuthority: "current",
      activity: { session: feedSession, state: "idle" },
    });
    f.reporter.status({
      state: "connected",
      capabilities: ["permissions.list", "questions.list", "forms.list"],
      requestFeeds: ["permissions.feed", "forms.feed"],
    });
    await f.harness.core.hydrate!([feedSession], undefined, {
      priority: "interactive",
    });
    assertEquals(pulledPermissions, []);
    assertEquals(pulledForms, []);
    assertEquals(pulledQuestions, [feedSession]);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("desiredLiveDemandFor and planHostDemandSync derive publication subscriptions and native hold/release sets from distinct owners", () => {
  const state = {
    viewerSubscriptions: new Map<string, number>([
      ["tstv1-viewer", 2],
      ["tstv1-zero", 0],
    ]),
    retainedHolds: new Set<string>(["tstv1-retained", "tstv1-held"]),
    childHolds: new Set<string>(["tstv1-child"]),
    archiveHolds: new Set<string>(["tstv1-archive"]),
    captures: new Map<string, unknown>([
      ["tstv1-cap-held", {}],
      ["tstv1-cap-released", {}],
    ]),
    nativeHolds: new Map<
      string,
      { status: "holding" | "held" | "releasing" }
    >([
      ["tstv1-held", { status: "held" }],
      ["tstv1-cap-held", { status: "held" }],
      ["tstv1-stale", { status: "held" }],
      ["tstv1-releasing", { status: "releasing" }],
    ]),
  };
  assertEquals(desiredLiveDemandFor("tstv1-viewer", state), true);
  assertEquals(desiredLiveDemandFor("tstv1-retained", state), true);
  assertEquals(desiredLiveDemandFor("tstv1-child", state), true);
  assertEquals(desiredLiveDemandFor("tstv1-archive", state), true);
  assertEquals(desiredLiveDemandFor("tstv1-cap-held", state), true);
  assertEquals(desiredLiveDemandFor("tstv1-cap-released", state), false);
  assertEquals(desiredLiveDemandFor("tstv1-stale", state), false);

  const plan = planHostDemandSync(state);
  assertEquals(plan.publicationSubscriptions, [
    { id: "tstv1-viewer", count: 2 },
  ]);
  assertEquals(
    plan.holdIDs.sort(),
    ["tstv1-archive", "tstv1-child", "tstv1-retained", "tstv1-viewer"].sort(),
  );
  assertEquals(plan.releaseIDs, ["tstv1-stale"]);
});

Deno.test("pre-start core.subscriptions does not invoke sessions.live.hold before adapter.start", async () => {
  const { harness, calls, sink } = fixture();
  const { core } = harness;
  try {
    core.subscriptions(id, 1);
    assertEquals(
      calls.filter(([name]) => name === "hold"),
      [],
      "live.hold must not fire before adapter.start() completes",
    );
    await core.start({ ...sink, retainedSessions: [] });
    assertEquals(
      calls.filter(([name]) => name === "hold"),
      [["hold", { ids: [id] }]],
    );
  } finally {
    await core.stop();
  }
});

Deno.test("retained session survives viewer unsubscribe and releases once retired from retainedSessions", async () => {
  let retained: string[] = [id];
  const { harness, calls, sink } = fixture();
  const { core } = harness;
  try {
    await core.start({
      ...sink,
      get retainedSessions() {
        return retained;
      },
    });
    assertEquals(calls.filter(([name]) => name === "hold"), [
      ["hold", { ids: [id] }],
    ]);
    core.subscriptions(id, 1);
    core.subscriptions(id, 0);
    // Still in retainedSessions -> must NOT release native hold on tab close.
    assertEquals(calls.filter(([name]) => name === "release"), []);

    // Retire from retainedSessions -> next unsubscribe releases native hold cleanly.
    retained = [];
    core.subscriptions(id, 1);
    core.subscriptions(id, 0);
    assertEquals(calls.filter(([name]) => name === "release"), [
      ["release", { ids: [id] }],
    ]);
  } finally {
    await core.stop();
  }
});

Deno.test("detach clears childHolds so stale helper children are not re-held after placeChanged", async () => {
  let place = { ...environment, epoch: 1 };
  const f = fixture(undefined, true, () => place);
  const { core } = f.harness;
  try {
    await core.start({ ...f.sink, retainedSessions: [] });
    core.subscriptions(id, 1);
    f.reporter.transcript({
      stream: f.liveStream(),
      session: id,
      upsert: {
        messages: [helperTask("m-parent", child)],
      },
    });
    await Promise.resolve();
    const holdsBefore = f.calls.filter(([name]) => name === "hold");
    assert(
      holdsBefore.some(([, input]) =>
        (input as { ids: string[] }).ids.includes(child)
      ),
      "expected helper child to be held before placeChanged",
    );

    f.calls.length = 0;
    place = { ...environment, epoch: 2 };
    await f.harness.placeChanged();
    const holdsAfter = f.calls.filter(([name]) => name === "hold");
    assertEquals(holdsAfter, [["hold", { ids: [id] }]]);
  } finally {
    await core.stop();
  }
});

Deno.test("placeChanged restores publication subscriptions so new message.upsert publishes to live fanout and held retention (existing=false)", async () => {
  let place = { ...environment, epoch: 1 };
  const f = fixture(undefined, true, () => place);
  const { core } = f.harness;
  const heldWrites: { id: string; op: ContentOp; existing: boolean }[] = [];
  f.publication.bindRetention((sessionID, input, existing) => {
    heldWrites.push({ id: sessionID, op: heldOperation(input), existing });
  });
  try {
    await core.start({ ...f.sink, retainedSessions: [] });
    core.subscriptions(id, 1);
    assertEquals(f.publication.subscribed(id), true);

    place = { ...environment, epoch: 2 };
    await f.harness.placeChanged();
    assertEquals(f.publication.subscribed(id), true);

    f.calls.length = 0;
    heldWrites.length = 0;
    f.reporter.transcript({
      stream: f.liveStream(),
      session: id,
      upsert: {
        messages: [{
          id: "m-after-reattach",
          role: "assistant",
          time: { created: 10, completed: 11 },
          terminal: true,
          parts: [{ id: "p-1", kind: "text", text: "Delivered live" }],
        }],
      },
    });
    const contentCalls = f.calls.filter(([name]) => name === "content");
    assert(
      contentCalls.some(([, sessionID, op]) =>
        sessionID === id && (op as ContentOp).op === "message.upsert" &&
        ((op as Extract<ContentOp, { op: "message.upsert" }>).message.id ===
          "m-after-reattach")
      ),
      "expected live fanout message.upsert after placeChanged",
    );
    assert(
      heldWrites.some((entry) =>
        entry.id === id && entry.existing === false &&
        entry.op.op === "message.upsert" &&
        entry.op.message.id === "m-after-reattach"
      ),
      "expected held retention message.upsert with existing=false after placeChanged",
    );
  } finally {
    await core.stop();
  }
});

Deno.test("late sessions.live.hold capability declaration synchronizes viewer and retained demand", async () => {
  const f = fixture();
  const { core } = f.harness;
  try {
    await core.start({ ...f.sink, retainedSessions: [id] });
    // First declare capabilities WITHOUT sessions.live.hold, then stop/restart
    // or verify late enablement after capabilities exclude it.
    await core.stop();
    f.calls.length = 0;

    let reportPort: ReportPort | undefined;
    const heldIDs: string[][] = [];
    const pub = new TranscriptPublication({
      replayops: 20,
      replaybytes: 20000,
    });
    const hosted = hostContractAdapter({
      adapter(report) {
        reportPort = report;
        return {
          start() {
            report.open({});
            report.status({ state: "connected", capabilities: [] });
            return Promise.resolve({});
          },
          stop() {
            return Promise.resolve({});
          },
          retire() {
            return Promise.resolve({});
          },
          sessions: {
            identities: () => Promise.resolve({ items: [] }),
            get: () => Promise.resolve({ session }),
            list: () => Promise.resolve({ items: [] }),
            children: () => Promise.resolve({ items: [] }),
          },
          messages: { list: () => Promise.resolve({ items: [] }) },
          capabilities: {
            "sessions.live": {
              hold(input) {
                heldIDs.push([...input.ids]);
                return Promise.resolve({});
              },
              release() {
                return Promise.resolve({});
              },
            },
          },
        };
      },
      registration: {
        kind: "fixture",
        sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
      },
      environment,
      settings,
      publication: pub,
      bridgeDeps: { now: () => 1, diagnostic() {} },
    });
    try {
      await hosted.core.start({ ...f.sink, retainedSessions: [id] });
      hosted.core.subscriptions(child, 1);
      assertEquals(heldIDs, []);
      reportPort!.status({
        capabilities: ["sessions.live.hold", "sessions.live.release"],
      });
      await Promise.resolve();
      assertEquals(heldIDs.flat().sort(), [id, child].sort());
    } finally {
      await hosted.core.stop();
    }
  } finally {
    await core.stop();
  }
});

Deno.test("core.stop with active archive witness clears archiveCounts cleanly without NaN", async () => {
  const f = fixture(undefined, true, environment, {
    "messages.snapshot": {
      snapshot() {
        return Promise.resolve({ items: [] });
      },
    },
  });
  const { core } = f.harness;
  try {
    await core.start({ ...f.sink, retainedSessions: [] });
    const witness = core.retainArchiveWitness!(id, ["m1"]);
    await core.stop();
    assertEquals(witness.signal.aborted, true);
    // Calling release again after stop must be a safe no-op.
    witness.release();

    // Restart and retain/release another witness to prove archiveCounts was not corrupted with NaN.
    f.calls.length = 0;
    await core.start({ ...f.sink, retainedSessions: [] });
    const second = core.retainArchiveWitness!(id, ["m2"]);
    await Promise.resolve();
    second.release();
    await Promise.resolve();
    assertEquals(
      f.calls.filter(([name]) => name === "release"),
      [["release", { ids: [id] }]],
    );
  } finally {
    await core.stop();
  }
});
