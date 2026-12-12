// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  Adapter,
  CheckResult,
  ReportPort,
  SessionID,
} from "@otk/contract";
import type { HarnessSink } from "@otk/harness";
import {
  type ContentOp,
  type OperationContext,
  OperationFailure,
} from "@otk/protocol";
import { hostContractAdapter } from "../../../../core/reports/host.ts";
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

function fixture(
  check?: CheckResult,
  includeCapabilities = true,
  place = environment as
    | typeof environment
    | (() => typeof environment | undefined),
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
  let sent: "accepted" | "busy" | "future" | "auth" = "accepted";
  function setSend(value: typeof sent) {
    sent = value;
  }
  function adapter(report: ReportPort): Adapter {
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
        get(input) {
          calls.push(["get", input]);
          return Promise.resolve({ session });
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
        list(input) {
          calls.push(["messages", input]);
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
          return Promise.resolve({
            items: [{
              id: "history",
              role: "user",
              time: { created: 1 },
              parts: [{ id: "p", kind: "text", text: "raw" }],
            }],
            older: "back",
          });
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
        }
        : undefined,
    };
  }
  const harness = hostContractAdapter({
    adapter,
    registration: {
      kind: "test",
      check: check && function checkDependencies(input) {
        calls.push(["check", input]);
        return Promise.resolve(check);
      },
    },
    environment: place,
    settings,
    sink,
    publication,
    bridgeDeps: {
      now: function now() {
        return 10;
      },
      diagnostic: function diagnostic(value) {
        calls.push(["diagnostic", value]);
      },
    },
  });
  return { harness, calls, sink, setSend, publication };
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
