// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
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
  SessionIdentitiesResult,
} from "@otk/contract";
import {
  type DigestPort,
  ExternalToolSignIns,
  type Harness,
  type HarnessSink,
} from "@otk/harness";
import {
  type ContentOp,
  derivedValue,
  type HistoryEntry,
  type ImageSource,
  knownDerived,
  type Message,
  type MessagePage,
  type OperationContext,
  OperationFailure,
  reduceMessage,
  type TaskImagePage,
  type TaskImagePageInput,
} from "@otk/protocol";
import { DigestBridge } from "../../../../core/digest/bridge.ts";
import type { ReaderReadResult } from "../../../../core/digest/reader-generations.ts";
import { decideDelivery } from "../../../../core/features/prompt-ledger/scheduler.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import {
  type ContractHostOptions,
  hostContractAdapter,
  hostContractAdapterInPlace,
} from "../../../../core/reports/host.ts";
import { reportedReads } from "../../../../core/reports/reads.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import { cfg } from "../../../support/config.ts";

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

Deno.test("a hosted page uses its session fact without opening a separate session read", async function testPageSessionAuthority() {
  let pointReads = 0;
  const { harness, sink } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function readPage() {
      return Promise.resolve({ items: [], page: { session } });
    },
    {
      session() {
        pointReads++;
        return Promise.resolve({ session });
      },
    },
  );
  await harness.core.start(sink);
  try {
    const page = await harness.core.listMessages(id, {});
    assertEquals(page.session.title, session.title);
    assertEquals(pointReads, 0);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("a coherent cold page can advance its own rollback observation", async function testColdPageRollback() {
  let current: SessionFact = {
    ...session,
    revert: { boundaryID: "cut", messageIDs: ["cut"], files: [] },
  };
  const { harness, sink, publication } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function readPage() {
      return Promise.resolve({ items: [], page: { session: current } });
    },
  );
  await harness.core.start(sink);
  try {
    const first = await harness.core.listMessages(id, {});
    assertEquals(first.session.revert?.boundaryID, "cut");
    current = session;
    const restored = await harness.core.listMessages(id, {});
    assertEquals(restored.session.revert, undefined);
    assertEquals(restored.version.revision, first.version.revision + 1);
    assertEquals(restored.version, publication.replay.version(id));
    assertEquals(restored.from.epoch, restored.clock.epoch);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("live and queried session failures have the same presentation", async function testHostedFailureCoherence() {
  const failure = {
    revision: 1,
    currentRequestID: "request",
    observations: [{
      id: "request",
      source: "http" as const,
      message: "Not admitted",
      operation: undefined,
    }],
  };
  const { harness, sink, calls, reporter, liveStream } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    {
      session() {
        return Promise.resolve({ session: { ...session, failure } });
      },
    },
  );
  await harness.core.start(sink);
  try {
    const stream = liveStream();
    harness.core.subscriptions(id, 1);
    reporter.sessions({ stream, upsert: [{ ...session, failure }] });
    reporter.transcript({ stream, session: id, state: { failure } });
    const state = (await harness.core.getSession(id)).errorState;
    const row = calls.findLast(function upsert([kind]) {
      return kind === "upsert";
    })?.[1] as import("@otk/protocol").SessionMetadata;
    assertEquals(state, row.attention.errorState);
    const report = calls.findLast(function errorState([kind, , op]) {
      return kind === "content" &&
        (op as ContentOp | undefined)?.op === "session.error";
    })?.[2] as Extract<ContentOp, { op: "session.error" }> | undefined;
    assertEquals(state, report?.errorState);
    assertEquals(state?.observations[0]?.message, "Not admitted");
  } finally {
    await harness.core.stop();
  }
});

function fixture(...args: Parameters<typeof hostFixture>) {
  const host = hostFixture(...args);
  return Object.assign(host, { harness: hostContractAdapter(host.options) });
}

function hostFixture(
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
  digest?: Parameters<typeof hostContractAdapter>[0]["digest"],
  startDigest?: Parameters<typeof hostContractAdapter>[0]["startDigest"],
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
  const options: ContractHostOptions = {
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
  };
  function liveStream() {
    return stream;
  }
  return {
    options,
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
    return calls.filter(function invalidation([name, value]) {
      return name === "invalidate" &&
        (value as { sessionID?: string }).sessionID === id;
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
  const unavailable = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const keys: { id: SessionID; messageID: string }[] = [];
  let replacement: Message | undefined;
  let settled: Extract<ContentOp, { op: "part.upsert" }> | undefined;
  const { harness, sink, reporter, liveStream, calls } = fixture(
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
        return keys.length === 1 ? first.promise : retry.promise;
      },
    },
  );
  const { core } = harness;
  await core.start({
    ...sink,
    content(sessionID, op, clock) {
      sink.content(sessionID, op, clock);
      if (sessionID !== id) return;
      if (op.op === "message.upsert") replacement = op.message;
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
      assert(JSON.stringify(page.items).includes("trusted prefix"));
      assertEquals(keys, [key]);
    }
    const retried = await core.listMessages(id, { retryRecovery: true });
    assertEquals(retried.recovering, [
      { ...part, generation: 2, state: "recovering" },
    ]);
    assertEquals(keys, [key, key]);
    retry.resolve({ message: repaired });
    await ready.promise;
    assertEquals(
      replacement?.parts.map(function part({ id }) {
        return id;
      }),
      ["prefix", "missing"],
    );
    assert(JSON.stringify(replacement).includes("repaired line"));
    assert(!JSON.stringify(replacement).includes("unfinished tail"));
    assertEquals((await core.listMessages(id, {})).recovering, []);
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
  } finally {
    first.resolve({ message: repaired });
    retry.resolve({ message: repaired });
    await core.stop();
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

Deno.test("live native metadata reconciles without waiting for the agent catalog", async function testHostedLiveMetadata() {
  const colors = Promise.withResolvers<
    { items: { id: string; color: string }[] }
  >();
  const published = Promise.withResolvers<ContentOp>();
  let reads = 0;
  const f = fixture(undefined, true, environment, {
    "catalogs.session": {
      agents() {
        reads++;
        return colors.promise;
      },
    },
  });
  const { core } = f.harness;
  const deliver = f.sink.content;
  f.sink.content = function content(id, op, clock) {
    deliver(id, op, clock);
    if (op.op === "agent.colors") published.resolve(op);
  };
  await core.start(f.sink);
  try {
    core.subscriptions(id, 1);
    const stream = f.liveStream();
    const clock = f.publication.replay.clock(id);
    f.reporter.transcript({
      stream,
      session: id,
      upsert: {
        messages: ["one", "two"].map(function reply(id): MessageFact {
          return {
            id,
            role: "assistant",
            agent: "build",
            time: { created: 1 },
            parts: [],
          };
        }),
      },
      metadataIncomplete: true,
    });
    assertEquals(
      f.calls.filter(function observation([kind]) {
        return kind === "content";
      }).map(function op([, , value]) {
        return (value as ContentOp).op;
      }),
      ["message.upsert", "message.upsert", "stream.reconcile"],
    );
    assertEquals(f.publication.replay.clock(id).epoch, clock.epoch);
    await Promise.resolve();
    assertEquals(reads, 1);
    colors.resolve({ items: [{ id: "build", color: "accent" }] });
    assertEquals(await published.promise, {
      op: "agent.colors",
      colors: { build: "accent" },
    });
  } finally {
    colors.resolve({ items: [] });
    await core.stop();
  }
});

Deno.test("helper progress decorates unheld pages without replacing the native task result", async function testHostedTaskResult() {
  const row = helperTask("reply", child);
  Object.assign(row.parts[0].call!, {
    agent: "general",
    description: "Inspection",
    output: "Native result",
    status: "completed",
    time: { end: 5 },
  });
  const { harness, calls, sink, reporter, liveStream } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function listBodies() {
      return Promise.resolve({ items: [row] });
    },
  );
  const { core } = harness;
  await core.start(sink);
  try {
    const stream = liveStream();
    reporter.sessions({
      stream,
      activity: [{ session: child, state: "ended", at: 5 }],
    });
    const page = await core.listMessages(id, {});
    const part = page.items[0]?.parts[0];
    assert(part?.kind === "tool" && part.call.tool === "task");
    assertEquals(part.call.agent, "general");
    assertEquals(part.call.description, "Inspection");
    assertEquals(part.call.output, "Native result");
    assertEquals(part.call.time.end, 5);
    assertEquals(part.call.progress?.state, "ready");
    assert(!("parts" in part.call));
    reporter.sessions({
      stream,
      activity: [{ session: child, state: "busy", at: 6 }],
    });
    assertEquals(
      calls.filter(function unsolicited([kind, value, op]) {
        return kind === "hold" &&
            (value as { ids: string[] }).ids.includes(child) ||
          kind === "content" && (op as ContentOp).op === "task.progress";
      }),
      [],
    );
  } finally {
    await core.stop();
  }
});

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

Deno.test("contract hosting: providers use the place's shared sign-in registry", async function testHostedSignIn() {
  const launch = {
    argv: ["fixture-cli", "login"] as const,
    cwd: workspace.path,
  };
  const tools = new ExternalToolSignIns(
    [{
      id: "fixture-tool",
      name: "Fixture CLI",
      description: "Uses Fixture CLI",
      probe: () => Promise.resolve("signed-out"),
      launch: () => launch,
    }],
    () => environment.epoch,
    () => {},
  );
  const { options, sink, declare } = hostFixture(undefined, true, environment, {
    providers: {
      list: () =>
        Promise.resolve({
          items: [{
            id: "provider",
            name: "Provider",
            methods: [{
              kind: "external",
              id: "cli",
              label: "Fixture CLI",
              source: tools.snapshot("fixture-tool"),
            }],
            connections: [],
          }],
        }),
      start: () => Promise.resolve({}),
      attempt: () => Promise.resolve({ state: "complete" }),
      complete: () => Promise.resolve({}),
      cancel: () => Promise.resolve({}),
      account: () => Promise.resolve({}),
    },
  });
  const harness = hostContractAdapterInPlace(
    {
      capabilities: { externalTools: tools },
      environmentView: () => environment,
    },
    environment.id,
    options,
  );
  await tools.refresh("fixture-tool");
  await harness.core.start(sink);
  try {
    declare([
      "providers.list",
      "providers.start",
      "providers.attempt",
      "providers.complete",
      "providers.cancel",
      "providers.account",
    ]);
    const providers = harness.capabilities.providers;
    assert(providers);
    const [provider] = await providers.list({ directory: workspace.path });
    const [method] = provider.methods;
    assert(method.kind === "external");
    assertEquals(method.source?.signIn, true);
    assertStrictEquals(harness.capabilities.externalTools, tools);
    const request = {
      kind: "external",
      integrationID: provider.id,
      methodID: method.id,
      directory: workspace.path,
      signIn: true,
    } as const;
    assertEquals(await providers.signInToolID?.(request), "fixture-tool");
    const terminal = providers.signIn?.(request);
    assertEquals(terminal?.argv, launch.argv);
    assertEquals(terminal?.cwd, launch.cwd);
  } finally {
    await harness.core.stop();
    tools.retire();
  }
});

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
                  signOut: true,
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
  const external = row.methods[3];
  assert(external.kind === "external");
  assertEquals(external.source?.signOut, undefined);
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

Deno.test("the host brackets native removal and retains one tombstone report", async function testHostedRemoval() {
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
          if (removed !== id) return Promise.reject(new Error("Foreign ID"));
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
    await assertRejects(
      () => f.harness.capabilities.sessionActions!.remove("clcv1-foreign"),
      Error,
      "Foreign ID",
    );
    assertEquals(events, []);
    await f.harness.capabilities.sessionActions!.remove(id);
    assertEquals(events, [
      ["begin", id],
      ["effect", id],
      ["observed", id, "Example"],
      ["confirmed", id],
    ]);
    f.reporter.sessions({ stream: f.liveStream(), remove: [id] });
    f.reporter.sessions({
      stream: f.liveStream(),
      upsert: [session],
      remove: [id],
    });
    assertEquals(events.length, 4);
    assertEquals(
      f.calls.filter(([kind]) => kind === "remove" || kind === "upsert"),
      [],
    );
    f.reporter.sessions({ stream: f.liveStream(), upsert: [session] });
    assertEquals(f.calls.filter(([kind]) => kind === "upsert").length, 1);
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
    registration: { kind: "test" },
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

Deno.test("hosted session lists preserve their native cursor and fall back only on unsupported worker reads", async function testHostedListReader() {
  const requests: unknown[] = [];
  let answer: "served" | "unsupported" | "failed" = "served";
  const { harness, sink, calls } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      scope() {},
      release() {},
      readMember(input) {
        requests.push(input);
        if (answer === "failed") {
          return Promise.reject(new Error("Worker stopped"));
        }
        if (answer === "unsupported") return Promise.resolve({ served: false });
        return Promise.resolve({
          served: true,
          value: {
            items: [{ ...session, title: "Worker title" }],
            cursor: "native-older",
            sourceGeneration: "native-cut",
          },
        });
      },
    },
  );
  const { core } = harness;
  const input = { directory: workspace.path, parentID: null, limit: 8 };
  try {
    await core.start(sink);
    const page = await core.listSessions(input);
    assertEquals(page.items.map((row) => row.title), ["Worker title"]);
    assertEquals(page.older, "native-older");
    assertEquals(JSON.parse(String(page.generation))[1], "native-cut");
    assertEquals(requests, [{
      member: "sessions.list",
      input: { workspace, rootsOnly: true, limit: 8 },
    }]);
    assertEquals(calls.filter(([kind]) => kind === "list"), []);

    answer = "failed";
    await assertRejects(
      () => core.listSessions(input),
      Error,
      "Worker stopped",
    );
    assertEquals(calls.filter(([kind]) => kind === "list"), []);

    answer = "unsupported";
    const fallback = await core.listSessions(input);
    assertEquals(fallback.items.map((row) => row.id), [id]);
    assertEquals(calls.filter(([kind]) => kind === "list").length, 1);
  } finally {
    await core.stop();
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
const recalled = {
  input: "text",
  mode: "normal",
  parts: [{ kind: "text", text: "text" }],
  time: 3,
} satisfies HistoryEntry;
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
    assertEquals(f.captured, [{ name, input, signal }]);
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

Deno.test("local prompt queue policy does not advertise a native inbox", async function testLocalPromptDelivery() {
  const { harness, sink } = fixture(undefined, true, environment, {
    "prompt.delivery": {
      queue: "after-idle",
      steer: false,
      recall: "before-handoff",
      interruptScope: "session-and-task-jobs",
    },
  });
  await harness.core.start(sink);
  try {
    assertEquals(harness.capabilities.prompt?.delivery, {
      queue: "after-idle",
      steer: false,
      recall: "before-handoff",
      interruptScope: "session-and-task-jobs",
      commandIdentity: true,
      shellPrompt: true,
    });
    assertEquals(harness.capabilities.promptDelivery, undefined);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("contract hosting lists a child's live question from its parent's request scope", async function testHostedQuestionFamily() {
  const index = new IndexStore();
  const pulls: SessionID[] = [];
  const { harness, sink, reporter, liveStream } = fixture(
    undefined,
    true,
    environment,
    {
      questions: {
        list({ id }) {
          pulls.push(id);
          return Promise.resolve({ items: [] });
        },
        answer() {
          return Promise.resolve({});
        },
      },
    },
  );
  await harness.core.start({
    ...sink,
    retainedSessions: [],
    index,
    indexUpsert: index.upsertMetadata.bind(index),
  });
  try {
    const stream = liveStream();
    reporter.sessions({
      stream,
      upsert: [session, { ...session, id: child, parentID: id }],
    });
    reporter.requests({
      stream,
      session: child,
      upsert: [{ kind: "question", id: "ask" }],
    });
    const questions = harness.capabilities.questions!;
    const rows = await questions.listQuestions(id);
    assertEquals(rows.map((row) => [row.id, row.sessionID]), [["ask", child]]);
    reporter.requests({ stream, session: child, remove: ["ask"] });
    assertEquals(await questions.listQuestions(id), []);
    assertEquals(pulls, [id, id]);
  } finally {
    await harness.core.stop();
  }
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
  await f.harness.core.stop();
});

Deno.test("contract hosting: project edits without expected values do not read a snapshot", async function testUnconditionalProjectEdit() {
  const f = maximal(), op = operation();
  await f.harness.core.start(f.sink);
  try {
    f.declare(["projects.native.read", "projects.native.edit"]);
    const target = { projectID: "native-project", directory: "/work" };
    const patch = { name: "after" };
    const edit = await f.harness.capabilities.projectEdit!.prepare(
      target,
      patch,
    );
    assertEquals(f.captured, []);
    assertEquals((await edit(op)).values.name, "after");
    assertEquals(f.captured, [{
      name: "projects.native.edit",
      input: { workspace, projectID: target.projectID, patch },
      signal: op.signal,
    }]);
  } finally {
    await f.harness.core.stop();
  }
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
    ["invalidate", { version: { generation: 1, revision: 0 } }],
    ["start", { environment, settings }],
    ["connection", "connected"],
    ["hold", { ids: [id] }],
  ]);
  await harness.core.stop();
  assertEquals(calls.at(-1), ["stop", { intent: "detach" }]);
});

Deno.test("a hosted start cannot replace a live sink or overlap teardown", async function testHostedStartOwnership() {
  const { harness: { core }, sink, calls } = fixture();
  const received: string[] = [];
  const replacement = {
    ...sink,
    connection(state: Parameters<HarnessSink["connection"]>[0]) {
      received.push(state);
    },
  };
  await core.start(sink);
  try {
    await assertRejects(
      () => core.start(replacement),
      Error,
      "already started",
    );
    const stop = core.stop();
    assert(core.stop() === stop);
    await assertRejects(
      () => core.start(replacement),
      Error,
      "already started",
    );
    await stop;
    assertEquals(received, []);
    await core.start(replacement);
    assertEquals(received, ["connected"]);
    assertEquals(calls.filter(([name]) => name === "start").length, 2);
  } finally {
    await core.stop();
  }
});

Deno.test("host stop cancels adapter startup while the instance worker is opening", async function testWorkerBootstrapCancellation() {
  const entered = Promise.withResolvers<void>();
  const worker = Promise.withResolvers<void>();
  const { harness, sink, calls } = fixture(
    undefined,
    true,
    environment,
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
  const opening = assertRejects(() => harness.core.start(sink));
  try {
    await Promise.race([entered.promise, opening]);
    await harness.core.stop();
    await opening;
    assertEquals(calls.some(([kind]) => kind === "start"), false);
  } finally {
    worker.resolve();
    await harness.core.stop();
  }
});

Deno.test("the worker observes only accepted native activity and transcript reports", async function testWorkerReportAuthority() {
  const observed: unknown[] = [];
  const f = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      scope() {},
      release() {},
      hydrate: () => Promise.resolve(),
      attention(sessionID) {
        observed.push(sessionID);
      },
      observeTranscript({ session, changed }, row) {
        observed.push([session, changed, row?.directory]);
      },
    },
    () => Promise.resolve(),
  );
  await f.harness.core.start(f.sink);
  try {
    const stream = f.liveStream();
    f.reporter.sessions({
      stream,
      upsert: [session],
      activity: [{ session: id, state: "busy" }],
    });
    f.reporter.transcript({ stream, session: id, changed: ["live-edit"] });
    f.reporter.close({ stream });
    f.reporter.sessions({ stream, activity: [{ session: id, state: "idle" }] });
    f.reporter.transcript({ stream, session: id, changed: ["stale-edit"] });
    assertEquals(observed, [id, [id, ["live-edit"], workspace.path]]);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("the host preserves the index tombstone against native activity from the same start", async function testHostDurableRemoval() {
  const f = fixture();
  await f.harness.core.start(f.sink);
  try {
    const stream = f.liveStream();
    f.reporter.sessions({ stream, upsert: [session] });
    f.harness.observeDurableRemoval(id);
    const before = f.calls.length;
    f.reporter.sessions({ stream, activity: [{ session: id, state: "busy" }] });
    assertEquals(f.calls.length, before);
    f.reporter.sessions({ stream, upsert: [session] });
    assert(
      f.calls.slice(before).some(([kind, row]) =>
        kind === "upsert" && (row as { id: string }).id === id
      ),
    );
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("the hosting worker observes only proven population in the reported scope", async function testWorkerProjectPopulation() {
  const observed: string[] = [];
  const f = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      scope() {},
      release() {},
      hydrate: () => Promise.resolve(),
      observeProjectPopulation(directory) {
        observed.push(directory);
      },
    },
    () => Promise.resolve(),
  );
  await f.harness.core.start(f.sink);
  try {
    const stream = f.liveStream();
    f.reporter.projects({
      stream,
      directoryScope: ["/populated", "/unknown", "/empty"],
      directories: {
        complete: { authority: "current" },
        items: [
          { directory: "/populated", sessions: 1, owners: [] },
          {
            directory: "/unknown",
            sessions: 1,
            owners: [],
            populationUnknown: true,
          },
          { directory: "/empty", sessions: 0, owners: [] },
          { directory: "/other", sessions: 1, owners: [] },
        ],
      },
    });
    f.reporter.close({ stream });
    f.reporter.projects({
      stream,
      directories: {
        complete: { authority: "current" },
        items: [{ directory: "/retired", sessions: 1, owners: [] }],
      },
    });
    assertEquals(observed, ["/populated"]);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("the hosting worker advances native authority only when its report stream opens", async function testWorkerReportConnection() {
  const lifecycle: string[] = [];
  const worker = {
    scope() {},
    release() {},
    readerConnecting() {
      lifecycle.push("open");
    },
    readerStatus(ready: boolean, replace = false) {
      if (!ready) lifecycle.push("disconnected");
      else lifecycle.push(replace ? "replace" : "ready");
    },
  };
  const f = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    worker,
    () => Promise.resolve(),
  );
  await f.harness.core.start(f.sink);
  try {
    f.reporter.status({ readerSetupChanged: true });
    f.reporter.close({ stream: f.liveStream() });
    f.reporter.status({ state: "reconnecting" });
    f.reporter.open({ instanceRestarted: true });
    f.reporter.status({ readerSetupChanged: true });
    assertEquals(lifecycle, [
      "open",
      "ready",
      "disconnected",
      "open",
      "replace",
    ]);
  } finally {
    await f.harness.core.stop();
  }
});

Deno.test("retained terminal inventory does not hold the body transcript", async function testRetainedTerminalOnly() {
  const { harness, sink, calls } = fixture();
  await harness.core.start({
    ...sink,
    retainedSessions: [id, child],
    retainedTerminalSessions: [child],
  });
  try {
    assertEquals(
      calls.find(function started([name]) {
        return name === "start";
      }),
      ["start", { environment, settings, retainedSessions: [child] }],
    );
    assertEquals(
      calls.find(function held([name]) {
        return name === "hold";
      }),
      ["hold", { ids: [id] }],
    );
  } finally {
    await harness.core.stop();
  }
});

Deno.test("the host replays only retained IDs from its own worker before native startup", async function testWorkerRetainedReplay() {
  const entered = Promise.withResolvers<void>();
  const replay = Promise.withResolvers<void>();
  const requests: unknown[] = [];
  const f = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      scope() {},
      release() {},
      hydrate(ids, signal, retained) {
        signal.throwIfAborted();
        requests.push([ids, retained]);
        entered.resolve();
        return replay.promise;
      },
    },
    () => Promise.resolve(),
  );
  const opening = f.harness.core.start({
    ...f.sink,
    retainedTerminalSessions: [child, "tstv2-foreign"],
  });
  try {
    await Promise.race([entered.promise, opening]);
    assertEquals(requests, [[[child], true]]);
    assertEquals(f.calls.some(([name]) => name === "start"), false);
    replay.resolve();
    await opening;
    assertEquals(f.calls.some(([name]) => name === "start"), true);
  } finally {
    replay.resolve();
    await opening.catch(function settled() {});
    await f.harness.core.stop();
  }
});

Deno.test("a hosted start invalidates only its own transcript epoch before bootstrap", async function testHostStartEpoch() {
  const first = fixture(), other = fixture();
  const { harness, sink, publication, calls } = first;
  const otherVersion = other.publication.replay.version(id);
  const invalidate = sink.invalidate;
  const cut = sink.bootstrapComplete;
  const observed: string[] = [];
  const target: HarnessSink = {
    ...sink,
    invalidate(value) {
      invalidate(value);
      observed.push("invalidate");
    },
    bootstrapComplete() {
      cut();
      observed.push("bootstrap");
    },
  };
  try {
    for (let generation = 1; generation <= 2; generation++) {
      await harness.core.start(target);
      first.reporter.sessions({
        stream: first.liveStream(),
        bootstrapped: true,
      });
      assertEquals(observed.splice(0), ["invalidate", "bootstrap"]);
      assertEquals(publication.replay.version(id), { generation, revision: 0 });
      assertEquals(other.publication.replay.version(id), otherVersion);
      first.reporter.close({ stream: first.liveStream() });
      assertEquals(observed, []);
      await harness.core.stop();
    }
    assertEquals(
      calls.filter(function isInvalidation([event]) {
        return event === "invalidate";
      }).length,
      2,
    );
  } finally {
    await harness.core.stop();
  }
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
  assertEquals(
    absent.calls.slice(0, 2).map(function event([name]) {
      return name;
    }),
    ["invalidate", "start"],
  );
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

Deno.test("host publishes page bodies before the scalar witness resolves", async function testPageScalarWitness() {
  const held = Promise.withResolvers<void>();
  const published = Promise.withResolvers<void>();
  const order: string[] = [];
  const boundary = {
    turnID: "outside",
    firstID: "previous-reply",
    lastID: "reply",
    complete: true,
  };
  const { harness, sink } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function list() {
      order.push("list");
      return Promise.resolve({
        items: [{
          id: "reply",
          role: "assistant",
          replyTo: "outside",
          time: { created: 2 },
          parts: [],
        }],
        page: { session },
        scalarWitness: "native-page-cut",
      });
    },
    {
      async scalars(input) {
        order.push("scalars");
        assertEquals(input, { id, witness: "native-page-cut" });
        await held.promise;
        return {
          page: {
            activePrompt: { messageID: "outside", agent: "review" },
            replyRanges: [boundary],
            questionSteps: [{
              messageID: "reply",
              turnID: "outside",
              timing: {
                start: 2,
                end: 4,
                terminal: true,
                source: "native",
                busy: [],
                waits: [],
              },
              questions: [{ callID: "ask" }],
            }],
          },
        };
      },
    },
  );
  await harness.core.start(sink);
  let resolved = false;
  const reading = harness.core.listMessages(id, {
    publish(page) {
      order.push("publish");
      assertEquals(page.items.map((row) => row.id), ["reply"]);
      assertEquals(page.prompt, undefined);
      published.resolve();
    },
  }).then(function resolve(page) {
    resolved = true;
    return page;
  });
  try {
    await Promise.race([published.promise, reading]);
    assertEquals(order, ["list", "publish", "scalars"]);
    assertEquals(resolved, false);
    held.resolve();
    const page = await reading;
    assertEquals(page.items.map((row) => row.id), ["reply"]);
    assertEquals(page.prompt, { id: "outside", agent: "review" });
    assertEquals(page.turns.outside.boundary, boundary);
    assertEquals(page.questionTurns?.[0].calls, ["ask"]);
    assertEquals(order, ["list", "publish", "scalars"]);
  } finally {
    held.resolve();
    await reading.catch(function failed() {});
    await harness.core.stop();
  }
});

Deno.test("host rejects page scalars when their published capture is replaced", async function testRetiredPageScalars() {
  const published = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const { harness, sink, publication } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function list() {
      return Promise.resolve({
        items: [],
        page: { session },
        scalarWitness: "retiring-cut",
      });
    },
    {
      async scalars() {
        await held.promise;
        return { page: { activePrompt: { messageID: "retired-prompt" } } };
      },
    },
  );
  await harness.core.start(sink);
  const reading = harness.core.listMessages(id, {
    publish() {
      published.resolve();
    },
  });
  try {
    await Promise.race([published.promise, reading]);
    publication.invalidate(id);
    held.resolve();
    await assertRejects(
      () => reading,
      DOMException,
      "Transcript read superseded",
    );
  } finally {
    held.resolve();
    await reading.catch(function failed() {});
    await harness.core.stop();
  }
});

Deno.test("last viewer release keeps an admitted scalar read on its native baseline", async function testPageBorrowKeepsNativeBaseline() {
  const held = Promise.withResolvers<void>();
  const published = Promise.withResolvers<void>();
  const { harness, calls, sink } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function list() {
      return Promise.resolve({
        items: [],
        page: { session },
        scalarWitness: "held-native-cut",
      });
    },
    {
      async scalars() {
        await held.promise;
        return { page: { activePrompt: { messageID: "native-prompt" } } };
      },
    },
  );
  const { core } = harness;
  await core.start(sink);
  core.subscriptions(id, 1);
  const reading = core.listMessages(id, {
    publish() {
      core.subscriptions(id, 0);
      published.resolve();
    },
  });
  function nativeDemand() {
    return calls.filter(function changesDemand([event]) {
      return event === "hold" || event === "release";
    });
  }
  try {
    await Promise.race([published.promise, reading]);
    assertEquals(nativeDemand(), [["hold", { ids: [id] }]]);
    held.resolve();
    assertEquals((await reading).prompt?.id, "native-prompt");
    assertEquals(nativeDemand(), [["hold", { ids: [id] }], ["release", {
      ids: [id],
    }]]);
  } finally {
    held.resolve();
    await reading.catch(function failed() {});
    await core.stop();
  }
});

Deno.test("host keeps selection and reply coverage that come from outside the body page", async function testPageFacts() {
  const { harness, sink } = fixture(
    undefined,
    true,
    environment,
    undefined,
    undefined,
    function list() {
      return Promise.resolve({
        items: [],
        older: "next",
        page: {
          session: { ...session, title: "Page title" },
          activePrompt: {
            messageID: "prompt-outside-page",
            model: { provider: "p", model: "m" },
          },
          replyRanges: [{
            turnID: "prompt-outside-page",
            firstID: "first",
            lastID: "last",
            complete: true,
          }],
        },
      });
    },
  );
  await harness.core.start(sink);
  try {
    const page = await harness.core.listMessages(id, {});
    assertEquals(page.items, []);
    assertEquals(page.older, "next");
    assertEquals(page.session.title, "Page title");
    assertEquals(page.prompt, {
      id: "prompt-outside-page",
      model: { provider: "p", model: "m" },
    });
    assertEquals(page.turns["prompt-outside-page"].boundary, {
      turnID: "prompt-outside-page",
      firstID: "first",
      lastID: "last",
      complete: true,
    });
  } finally {
    await harness.core.stop();
  }
});

Deno.test("host keeps terminal-only retention scalar and owns digest demand", async function testHostedDigestDemand() {
  const calls: unknown[][] = [];
  const f = fixture(
    undefined,
    true,
    environment,
    {
      "sessions.live": {
        hold({ ids }) {
          calls.push(["hold", ids]);
          return Promise.resolve({});
        },
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      hydrate(ids, signal) {
        calls.push(["hydrate", ids, signal]);
        return Promise.resolve();
      },
      scope(owner, scope) {
        calls.push(["scope", owner, scope]);
      },
      release(owner) {
        calls.push(["release", owner]);
      },
    },
  );
  const { core, capabilities } = f.harness;
  await core.start({
    ...f.sink,
    retainedSessions: [id, child],
    retainedTerminalSessions: [id],
  });
  try {
    const { signal } = new AbortController();
    await core.hydrate!([id], signal);
    const scope = { sessions: [child] };
    capabilities.digests!.scope("view", scope);
    capabilities.digests!.release("view");
    assertEquals(calls, [["hold", [child]], ["hydrate", [id], signal], [
      "scope",
      "view",
      scope,
    ], ["release", "view"]]);
  } finally {
    await core.stop();
  }
});

Deno.test("host uses the declared digest identities and falls back only when unsupported", async function testHostedDigestIdentities() {
  const ids = [child, id];
  const value: SessionIdentitiesResult = {
    items: [{
      id: child,
      workspace: { kind: "directory", path: "/worker" },
      parentID: id,
    }, { id, workspace }],
  };
  let response: ReaderReadResult | Error = { served: true, value };
  const late = Promise.withResolvers<ReaderReadResult>();
  const canceled = new AbortController();
  const { signal } = new AbortController();
  let workerReads = 0;
  const { harness, sink, calls } = fixture(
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
    undefined,
    {
      scope() {},
      release() {},
      readMember(request, owned) {
        assertEquals(request, {
          member: "sessions.identities",
          input: { ids },
        });
        workerReads++;
        if (owned === canceled.signal) return late.promise;
        assert(owned === signal);
        return response instanceof Error
          ? Promise.reject(response)
          : Promise.resolve(response);
      },
    },
  );
  const { core } = harness;
  function foregroundCalls() {
    return calls.filter(function identities([name]) {
      return name === "identities";
    });
  }
  await core.start(sink);
  try {
    assertEquals(await core.identities(ids, signal), [
      { id: child, directory: "/worker", parentID: id },
      { id, directory: "/work" },
    ]);
    assertEquals(foregroundCalls(), []);

    response = { served: true, value: { items: [] } };
    assertEquals(await core.identities(ids, signal), []);
    assertEquals(foregroundCalls(), []);

    response = { served: false };
    assertEquals(await core.identities(ids, signal), [
      { id, directory: "/work" },
      { id: child, directory: "", parentID: id },
    ]);
    assertEquals(foregroundCalls(), [["identities", { ids }, signal]]);

    const failure = new Error("Identity source unavailable");
    response = failure;
    assert(await assertRejects(() => core.identities(ids, signal)) === failure);

    const pending = core.identities(ids, canceled.signal);
    assertEquals(workerReads, 5);
    canceled.abort();
    late.resolve({ served: false });
    assert(await assertRejects(() => pending) === canceled.signal.reason);
    assert(
      await assertRejects(() => core.identities(ids, canceled.signal)) ===
        canceled.signal.reason,
    );
    assertEquals(workerReads, 5);
    assertEquals(foregroundCalls(), [["identities", { ids }, signal]]);
  } finally {
    await core.stop();
  }
});

Deno.test("host dispatches keyed digest image reads without retrying empty or failed attachments", async function testHostedDigestImages() {
  const background = {
    reads: ["images.list", "images.attachment"],
    setup() {
      return Promise.resolve({ setup: {} });
    },
  };
  const digest = new DigestBridge({
    provider: "fixture",
    statePath: "unused",
    policy: cfg().digest,
    background,
    publish() {},
  });
  const { signal } = new AbortController();
  const pageInput: TaskImagePageInput = {
    id,
    source: "tool",
    before: [8, "prior", "tool:tool1:0"],
    limit: 2,
    filter: "screen",
  };
  const gallery: TaskImagePage = {
    id,
    count: 5,
    complete: false,
    next: [7, "current", "tool:tool2:0"],
    items: [1, 0].map(function item(ordinal): TaskImagePage["items"][number] {
      return {
        messageID: "current",
        partID: `tool:tool2:${ordinal}`,
        source: "tool",
        name: `screen-${ordinal}.png`,
        mime: "image/png",
        created: 42,
        path: `/work/screen-${ordinal}.png`,
        size: 4,
        tool: "read",
        agent: "build",
        text: "screen evidence",
      };
    }),
  };
  const request = { sessionID: id, ...oldRef, maxBytes: 8 };
  const part = { ...uploaded, kind: "file", source: "upload" } as const;
  const workerFailure = new OperationFailure(
    "unavailable",
    "worker",
    undefined,
  );
  const workerReads: unknown[][] = [];
  digest.read = (function read(kind, input, options) {
    workerReads.push([kind, input]);
    assert(options.signal === signal);
    assertEquals(options.priority, "user");
    if (kind === "images.list") return Promise.resolve(gallery);
    if (kind !== "images.attachment") throw new Error("Unexpected worker read");
    const { partID } = input as typeof request;
    if (partID === "missing") return Promise.resolve([]);
    if (partID === "failed") return Promise.reject(workerFailure);
    return Promise.resolve([{ ref: oldRef, part }]);
  }) as DigestPort["read"];
  const foreground: string[] = [];
  const { harness, sink } = fixture(
    undefined,
    true,
    environment,
    {
      "index.background": background,
      images: {
        list() {
          foreground.push("images.list");
          return Promise.resolve({ items: [], count: 0, complete: true });
        },
        attachment() {
          foreground.push("images.attachment");
          return Promise.resolve({ attachment: uploaded });
        },
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    digest,
  );
  await harness.core.start(sink);
  try {
    const images = harness.capabilities.images!;
    assertEquals(await images.list(pageInput, signal), gallery);
    assertEquals(
      await images.list(
        { ...pageInput, source: "other" as ImageSource },
        signal,
      ),
      { id, count: 0, complete: false, items: [], unsupported: true },
    );
    assertEquals(await images.attachment(request, signal), oldUpload);
    const missing = { ...request, partID: "missing" };
    const failed = { ...request, partID: "failed" };
    assertEquals(await images.attachment(missing, signal), null);
    assert(
      await assertRejects(() => images.attachment(failed, signal)) ===
        workerFailure,
    );
    assertEquals(
      await digest.readMember({ member: "history.list", input: {} }, signal),
      { served: false },
    );
    assertEquals(workerReads, [
      ["images.list", pageInput],
      ["images.attachment", request],
      ["images.attachment", missing],
      ["images.attachment", failed],
    ]);
    assertEquals(foreground, []);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("host uses digest history, validates entire attachment batches, and falls back only on decline", async function testHostedDigestHistory() {
  const background = {
    reads: [
      "history.entry",
      "history.list",
      "history.attachment",
      "history.attachments",
    ],
    setup() {
      return Promise.resolve({ setup: {} });
    },
  };
  const digest = new DigestBridge({
    provider: "fixture",
    statePath: "unused",
    policy: cfg().digest,
    background,
    publish() {},
  });
  const path = { kind: "file", source: "path", path: "notes.txt" } as const;
  const entry: HistoryEntry = {
    input: "read notes",
    mode: "normal",
    time: 1,
    parts: [
      path,
      { ...path, range: { start: 3 } },
      { ...path, range: { start: 3, end: 3 } },
    ],
  };
  const part = { ...uploaded, kind: "file", source: "upload" } as const;
  const first = {
    ref: { messageID: "first-message", partID: "first-part" },
    part: { ...part, name: "first.png", dataBase64: "Yg==" },
  };
  const second = { ref: oldRef, part };
  const refs = [first.ref, second.ref];
  const workerFailure = new OperationFailure(
    "unavailable",
    "history.worker",
    undefined,
  );
  const { signal } = new AbortController();
  const workerReads: unknown[][] = [];
  let items = [first, second];
  digest.read = (function read(kind, input, options) {
    workerReads.push([kind, input]);
    assert(options.signal === signal);
    assertEquals(options.priority, "user");
    switch (kind) {
      case "history.entries": {
        const { keys } = input as { keys: { messageID: string }[] };
        switch (keys[0].messageID) {
          case "found":
            return Promise.resolve([entry]);
          case "missing":
            return Promise.resolve([]);
          case "failed":
            return Promise.reject(workerFailure);
        }
        break;
      }
      case "history.list":
        return Promise.resolve([entry]);
      case "history.attachments":
        return Promise.resolve(items);
    }
    throw new Error("Unexpected history worker read");
  }) as DigestPort["read"];
  const foreground: string[] = [];
  const { harness, sink } = fixture(
    undefined,
    true,
    environment,
    {
      "index.background": background,
      history: {
        entry() {
          foreground.push("history.entry");
          return Promise.resolve({ entry: recalled });
        },
        list() {
          throw new Error("History list fell back");
        },
        attachment() {
          throw new Error("Exact history attachment fell back");
        },
        attachments() {
          throw new Error("History attachment batch fell back");
        },
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    digest,
  );
  await harness.core.start(sink);
  try {
    const history = harness.capabilities.history!;
    assertEquals(await history.entry(id, "found", signal), entry);
    assertEquals(await history.entry(id, "missing", signal), undefined);
    assertEquals(await history.listHistory(signal, "/work"), [entry]);
    assertEquals(await history.attachments([], signal), []);
    assertEquals(await history.attachments(refs, signal), [first, second]);
    items = [second];
    assertEquals(await history.attachment(second.ref, signal), part);

    for (const invalid of [[first], [second, first], [first, second, second]]) {
      items = invalid;
      await assertRejects(
        () => history.attachments(refs, signal),
        Error,
        "Recalled attachment identities changed",
      );
    }
    items = [first];
    await assertRejects(
      () => history.attachment(second.ref, signal),
      Error,
      "Recalled attachment identities changed",
    );
    assert(
      await assertRejects(() => history.entry(id, "failed", signal)) ===
        workerFailure,
    );
    assertEquals(foreground, []);

    background.reads = background.reads.filter(
      (name) => name !== "history.entry",
    );
    assertEquals(await history.entry(id, "fallback", signal), recalled);
    assertEquals(foreground, ["history.entry"]);
    assertEquals(workerReads, [
      ["history.entries", { keys: [{ sessionID: id, messageID: "found" }] }],
      ["history.entries", { keys: [{ sessionID: id, messageID: "missing" }] }],
      ["history.list", { directory: "/work" }],
      ["history.attachments", { refs }],
      ["history.attachments", { refs: [second.ref] }],
      ["history.attachments", { refs }],
      ["history.attachments", { refs }],
      ["history.attachments", { refs }],
      ["history.attachments", { refs: [second.ref] }],
      ["history.entries", { keys: [{ sessionID: id, messageID: "failed" }] }],
    ]);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("host archive witness remains held after the viewer leaves", async function testArchiveWitness() {
  const holds: string[] = [];
  const f = fixture(undefined, true, environment, {
    "sessions.live": {
      hold({ ids }) {
        if (ids.includes(child)) holds.push("hold");
        return Promise.resolve({});
      },
      release({ ids }) {
        if (ids.includes(child)) holds.push("release");
        return Promise.resolve({});
      },
    },
    "messages.snapshot": {
      snapshot() {
        throw new Error("A validation read must not fetch bodies");
      },
    },
  });
  const { core } = f.harness;
  await core.start(f.sink);
  try {
    const records = ["record"];
    core.subscriptions(child, 1);
    const witness = core.retainArchiveWitness!(child, records);
    const page = await core.snapshotMessages!(child, {
      scope: { messageIDs: records, validate: true },
    });
    core.subscriptions(child, 0);
    assert(witness.matches(page.clock.epoch, page.revisions!));
    assertEquals(holds, ["hold"]);
    const stream = f.liveStream();
    f.reporter.transcript({ stream, session: child, changed: ["unrelated"] });
    assert(witness.matches(page.clock.epoch, page.revisions!));
    f.reporter.transcript({ stream, session: child, changed: ["record"] });
    assert(!witness.matches(page.clock.epoch, page.revisions!));
    f.publication.publish(child, { op: "message.remove", messageID: "record" });
    assert(!witness.matches(page.clock.epoch, page.revisions!));
    witness.release();
    witness.release();
    assertEquals(holds, ["hold", "release"]);
  } finally {
    await core.stop();
  }
});

Deno.test("host converts the required reads and captures the publication during message listing", async function testRequiredReads() {
  const { harness, calls, sink } = fixture();
  const { core } = harness;
  const { signal } = new AbortController();
  await core.start(sink);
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

Deno.test("host checks prompt branch authority at the native effect fence", async function testHostedPromptFence() {
  const { harness, calls, sink } = fixture();
  await harness.core.start(sink);
  try {
    const op = operation();
    await assertRejects(
      () =>
        harness.capabilities.prompt!.prompt({
          sessionID: id,
          messageID: "branch-fenced",
          mode: "normal",
          parts: [{ kind: "text", text: "Do not send this" }],
        }, {
          ...op,
          beforePrompt: function beforePrompt() {
            return Promise.reject(new Error("Branch changed"));
          },
        }),
      Error,
      "Branch changed",
    );
    assertEquals(
      calls.some(function checkpoint(call) {
        return call[0] === "intent";
      }),
      false,
    );
  } finally {
    await harness.core.stop();
  }
});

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

Deno.test("terminal-only demand asks the A10 reader only for missing live outcomes", async function testKeyedTerminalOutcomes() {
  const reads: ReaderReadInput[] = [];
  const f = fixture(
    undefined,
    true,
    undefined,
    {
      "sessions.live": {
        outcomes: () =>
          Promise.resolve({
            items: [{ id, terminal: { terminal: 10, runID: "live" } }],
          }),
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readMember(input) {
        reads.push(input);
        return Promise.resolve({
          served: true,
          value: {
            items: [
              {
                id: child,
                parentID: id,
                terminal: { terminal: 4, runID: "cold" },
              },
              { id, terminal: { terminal: 8, runID: "older" } },
            ],
          },
        });
      },
      scope() {},
      release() {},
      hydrate: () => Promise.resolve(),
    },
  );
  await f.harness.core.start({
    ...f.sink,
    retainedSessions: [],
    retainedTerminalSessions: [id, child],
  });
  try {
    f.reporter.sessions({
      stream: f.liveStream(),
      upsert: [session, { ...session, id: child, parentID: id }],
      bootstrapped: true,
    });
    await new Promise<void>(function nextTurn(resolve) {
      setTimeout(resolve, 0);
    });
    assertEquals(reads, [{
      member: "sessions.live.outcomes",
      input: { ids: [child] },
    }]);
    const published = f.calls.filter(([kind]) => kind === "upsert")
      .map(([, row]) => row as { id: string; activity?: { runID?: string } });
    assertEquals(
      published.filter((row) => row.id === id).at(-1)?.activity?.runID,
      "live",
    );
    assertEquals(
      published.filter((row) => row.id === child).at(-1)?.activity?.runID,
      "cold",
    );
    assertEquals(f.calls.some(([kind]) => kind === "hold"), false);
  } finally {
    await f.harness.core.stop();
  }
});
