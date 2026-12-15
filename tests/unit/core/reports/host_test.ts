// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  CheckResult,
  ReportPort,
  SessionID,
} from "@otk/contract";
import { type Harness, HarnessError, type HarnessSink } from "@otk/harness";
import { type OperationContext, OperationFailure } from "@otk/protocol";
import { decideDelivery } from "../../../../core/features/prompt-ledger/scheduler.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import { hostContractAdapter } from "../../../../core/reports/host.ts";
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

function fixture(
  check?: CheckResult,
  includeCapabilities = true,
  place = environment as
    | typeof environment
    | (() => typeof environment | undefined),
  extra?: AdapterCapabilities,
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
    content(value, op) {
      calls.push(["content", value, op]);
    },
    bootstrapComplete() {
      calls.push(["ready"]);
    },
    invalidate(value) {
      calls.push(["invalidate", value]);
    },
  };
  publication.bind(sink.content);
  let stream: string;
  let reporter: ReportPort;
  function declare(names: readonly string[]) {
    reporter.status({ capabilities: names });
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
          ...extra,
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
  return { harness, calls, sink, setSend, publication, declare };
}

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

const ref = { message: "m", part: "p" };
const oldRef = { messageID: "m", partID: "p" };
const uploaded = { name: "sample.png", mime: "image/png", dataBase64: "YQ==" };
const oldUpload = { kind: "file", source: "upload", ...uploaded };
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
      input: { idempotencyKey: "task-marker" },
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
