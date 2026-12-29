// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 5: the scheduler is proven against every event it can observe,
// not chosen cases. While native holds a blocker, generated sequences of
// every event kind must cause no dispatch and no failure; after the blocker
// clears, the held prompt is dispatched exactly once, then its successors in
// order. Runs with a fake port and the real V1 and V2 prompt ports.
import { assert, assertEquals } from "@std/assert";
import {
  OtkDb,
  promptLedgerMigrations,
  PromptLedgerStore,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import type {
  ContentOp,
  IndexMetadata,
  LedgerState,
  PromptBlocked,
  PromptDeliveryCapability,
  PromptInput,
  PromptReceipt,
  SessionMetadata,
} from "@otk/protocol";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { submissionCorrelation } from "../../../core/reports/capability-data.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import type { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { type V2Client, V2Prompt } from "@otk/harness-opencode-v2-server";
import {
  type Client as V1Client,
  opencodeV1Prompt as v1Prompt,
} from "@otk/harness-opencode-v1";

type Messages = NonNullable<ConstructorParameters<typeof V2Prompt>[4]>;
type Directory = Parameters<typeof v1Prompt>[1];
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

const v1: PromptDeliveryCapability = {
  queue: "after-idle",
  steer: false,
  recall: "before-handoff",
  interruptScope: "session-and-task-jobs",
  commandIdentity: true,
  shellPrompt: true,
};
const v2: PromptDeliveryCapability = {
  queue: "native",
  steer: true,
  recall: "native-pending",
  interruptScope: "session-and-attached-work",
  commandIdentity: false,
  shellPrompt: false,
};

/** Native truth, which the index may lag behind. */
interface World {
  busy: boolean;
  /** A non-synthetic V2 inbox item ahead of the prompt. */
  inbox: boolean;
  /** Prompt POSTs that reached native, by message ID. */
  dispatched: string[];
  /** Handoffs the port saw, dispatched or not. */
  attempts: number;
}

type Port = (
  input: PromptInput,
) => Promise<PromptReceipt | PromptBlocked>;

interface PortKind {
  name: string;
  delivery: PromptDeliveryCapability;
  sessionID: string;
  /** V1 hands only into an index-idle session: its race starts stale-idle. */
  indexIdleWhileBlocked: boolean;
  port(world: World): Port;
}

/** The fake adapter: a blocker holds while native is busy or its inbox has
 * work ahead. */
function fakePort(delivery: PromptDeliveryCapability): PortKind["port"] {
  return (world) => (input) => {
    world.attempts++;
    if (world.busy || world.inbox) {
      return Promise.resolve({
        state: "blocked",
        messageID: input.messageID!,
        blocker: delivery.queue === "native"
          ? "selection-needs-idle"
          : "native-busy",
      });
    }
    world.dispatched.push(input.messageID!);
    return Promise.resolve({
      messageID: input.messageID!,
      state: delivery.queue === "native" ? "queued" : "accepted",
    });
  };
}

/** The real V2 prompt port over a scripted native API. The session applies
 * `high`; every prompt asks for `low`, a real variant change. */
function v2Port(world: World): Port {
  let model = { providerID: "openai", id: "gpt", variant: "high" };
  const api = {
    session: {
      get: () => ({
        id: "ses_matrix",
        agent: "build",
        model,
        location: { directory: "/matrix" },
      }),
      active: () => world.busy ? { ses_matrix: {} } : {},
      switchModel: (input: { model: typeof model }) => {
        model = input.model;
        return {};
      },
      switchAgent: () => ({}),
      prompt: (input: { id: string }) => {
        world.dispatched.push(input.id);
        return { id: input.id };
      },
    },
    agent: { list: () => ({ data: [] }) },
  };
  const client = {
    signal: new AbortController().signal,
    sequence: (_id: string, run: () => Promise<unknown>) => run(),
    read: (run: (value: typeof api) => unknown) => Promise.resolve(run(api)),
    effect: (run: (value: typeof api) => unknown) => Promise.resolve(run(api)),
  } as unknown as V2Client;
  const reader = {
    inbox: () =>
      Promise.resolve({
        state: "available",
        items: world.inbox ? [{ id: "msg_other", type: "user" }] : [],
      }),
  } as unknown as Messages;
  const port = new V2Prompt(
    () => client,
    undefined,
    undefined,
    undefined,
    reader,
  );
  return (input) => {
    world.attempts++;
    assert(input.messageID);
    return port.prompt({ ...input, messageID: input.messageID });
  };
}

/** The real V1 prompt port over a scripted native API. */
function v1Port(world: World): Port {
  const client = {
    json: () =>
      Promise.resolve({
        ses_matrix: { type: world.busy ? "busy" : "idle" },
      }),
    request: (_path: string, options: { body: { messageID: string } }) => {
      world.dispatched.push(options.body.messageID);
      return Promise.resolve(null);
    },
  } as unknown as V1Client;
  const directory = {
    resolve: () => Promise.resolve("/matrix"),
    cached: () => "/matrix",
  } as unknown as Directory;
  const port = v1Prompt(client, directory, () => {});
  return async (input) => {
    world.attempts++;
    return (await port.prompt({
      ...input,
      messageID: submissionCorrelation(input.messageID),
    }))!;
  };
}

const kinds: PortKind[] = [
  {
    name: "fake V2",
    delivery: v2,
    sessionID: "tstv1-matrix",
    indexIdleWhileBlocked: false,
    port: fakePort(v2),
  },
  {
    name: "fake V1",
    delivery: v1,
    sessionID: "tstv1-matrix",
    indexIdleWhileBlocked: true,
    port: fakePort(v1),
  },
  {
    name: "V2 prompt port",
    delivery: v2,
    sessionID: "opcv2-ses_matrix",
    indexIdleWhileBlocked: false,
    port: v2Port,
  },
  {
    name: "V1 prompt port",
    delivery: v1,
    sessionID: "opcv1-ses_matrix",
    indexIdleWhileBlocked: true,
    port: v1Port,
  },
];

function row(
  id: string,
  status: IndexMetadata["status"],
  extra: Partial<IndexMetadata> = {},
): IndexMetadata {
  return {
    id,
    directory: "/matrix",
    projectID: "project",
    title: "Matrix",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status,
    activityAuthority: "current",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...extra,
  };
}

async function compose(kind: PortKind, world: World) {
  const db = new OtkDb(await fixture(), [
    sessionOwnersMigrations,
    promptLedgerMigrations,
  ], { busyms: 5000 });
  const send = kind.port(world);
  const native = stub({
    prompt: {
      delivery: kind.delivery,
      prompt: (input) => send(input),
      abort: () => Promise.resolve(),
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(native, db);
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  const ledger = new PromptLedger(rpc, index);
  rpc.bindSessions(instances, ownership);
  const lane = {
    listenSessionEffectSettled() {
      return function unlistenSessionEffectSettled() {};
    },
    sessionEffectPending: () => false,
    sessionEffect: (
      _principal: string,
      _id: string,
      _signal: AbortSignal,
      run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<unknown>,
    ) => run((ready) => ready),
  } as unknown as RequestCoordinator;
  const failures: string[] = [];
  const stop = ledger.open(() => ({ selected: kind.sessionID }) as never)
    .listen((frame) => {
      if ("rejection" in frame && frame.rejection) {
        failures.push(JSON.stringify(frame.rejection));
      }
    });
  return {
    db,
    rpc,
    index,
    ledger,
    instances,
    failures,
    store: new PromptLedgerStore<LedgerState>(db),
    start: () => ledger.start(lane, "local"),
    async [Symbol.asyncDispose]() {
      stop();
      ledger.close();
      await db.close();
    },
  };
}
type App = Awaited<ReturnType<typeof compose>>;

/** Let every pulse, handoff and lane run settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

let admitted = 0;
function messageID(): string {
  return `msg_matrix${String(admitted++).padStart(16, "0")}`;
}
async function enqueue(app: App, sessionID: string): Promise<string> {
  const id = messageID();
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID: id,
    mode: "normal",
    variant: "low",
    selectionEdits: ["variant"],
    parts: [{ kind: "text", text: id }],
  }).run();
  return id;
}

interface Step {
  app: App;
  sessionID: string;
  /** The index row while native stays blocked. */
  current(): IndexMetadata;
  set(next: IndexMetadata): void;
  admissions: string[];
  pick<T>(values: readonly T[]): T;
}
type Event = (step: Step) => void | Promise<void>;

const other = (step: Step) => `${step.sessionID}x`;
const content = (step: Step, op: ContentOp) =>
  step.app.ledger.content(step.sessionID, op);
const user = (id: string, inbox?: boolean) => ({
  id,
  sessionID: "s",
  role: "user" as const,
  time: { created: 1 },
  parts: [],
  ...(inbox ? { inbox: { delivery: "queue" as const } } : {}),
});

/** Every content op the ledger can observe. A new op fails type checking
 * here until it joins (addendum 5, protocol coverage). */
const contentEvents = {
  "session.selection": (s) =>
    content(s, { op: "session.selection", selection: { agent: "plan" } }),
  "stream.reconcile": (s) => content(s, { op: "stream.reconcile" }),
  "stream.recovery": (s) =>
    content(s, {
      op: "stream.recovery",
      messageID: "msg_reply",
      partID: "prt_a",
      generation: 1,
      state: "recovering",
    }),
  "task.progress": (s) =>
    content(s, {
      op: "task.progress",
      messageID: "msg_reply",
      partID: "prt_a",
      childSessionID: "child",
      summary: { revision: 1 } as never,
    }),
  "agent.colors": (s) => content(s, { op: "agent.colors", colors: {} }),
  "session.error": (s) => content(s, { op: "session.error" }),
  "question.upsert": (s) =>
    content(s, {
      op: "question.upsert",
      request: { id: "que_a", sessionID: s.sessionID, questions: [] },
    } as never),
  "question.remove": (s) =>
    content(s, {
      op: "question.remove",
      requestID: "que_a",
      sessionID: s.sessionID,
    }),
  "form.upsert": (s) =>
    content(s, {
      op: "form.upsert",
      request: { id: "frm_a", sessionID: s.sessionID },
    } as never),
  "form.remove": (s) => content(s, { op: "form.remove", requestID: "frm_a" }),
  "session.revert": (s) =>
    content(s, { op: "session.revert", messageIDs: [], files: [] }),
  "session.revert.committed": (s) =>
    content(s, { op: "session.revert.committed" } as never),
  // Unrelated replies and another client's queued prompt; never our ID.
  "message.upsert": (s) =>
    content(s, {
      op: "message.upsert",
      message: s.pick([
        { ...user("msg_reply"), role: "assistant", replyTo: "msg_earlier" },
        user("msg_inbox_other", true),
      ]) as never,
    }),
  "message.remove": (s) =>
    content(s, { op: "message.remove", messageID: "msg_unrelated" }),
  "message.clock": (s) =>
    content(s, {
      op: "message.clock",
      messageID: "msg_reply",
      lastOutput: 1,
    }),
  "part.upsert": (s) =>
    content(s, {
      op: "part.upsert",
      messageID: "msg_reply",
      part: { id: "prt_a", kind: "text", text: "x" } as never,
    }),
  "part.blocks": (s) =>
    content(s, {
      op: "part.blocks",
      messageID: "msg_reply",
      partID: "prt_a",
      from: 0,
      blocks: [],
      stream: {} as never,
      baseVersion: 0,
    }),
  "part.remove": (s) =>
    content(s, {
      op: "part.remove",
      messageID: "msg_reply",
      partID: "prt_a",
    }),
  "permission.upsert": (s) =>
    content(s, {
      op: "permission.upsert",
      request: { id: "per_a", sessionID: s.sessionID } as never,
    }),
  "permission.remove": (s) =>
    content(s, {
      op: "permission.remove",
      requestID: "per_a",
      sessionID: s.sessionID,
    }),
  "todo.set": (s) => content(s, { op: "todo.set", items: [] }),
  "diff.set": (s) => content(s, { op: "diff.set", files: [] }),
} satisfies Record<ContentOp["op"], Event>;

const asking = (permissions: number, questions = 0) => ({
  permissions,
  questions,
  childPermissions: 0,
  childQuestions: 0,
});

/** A change to every index field, keeping native blocked. Fields whose new
 * value would route elsewhere repeat the same row (a duplicate
 * notification); `status` repeats or retries, never idles. */
const metadataEvents = {
  id: (s) => s.app.index.upsertMetadata(row(other(s), "idle")),
  taskCreateMarker: (s) => s.set({ ...s.current(), taskCreateMarker: "m" }),
  owner: (s) => s.set(s.current()),
  ownerKind: (s) => s.set(s.current()),
  ownerSource: (s) => s.set(s.current()),
  parentID: (s) => s.set(s.current()),
  directory: (s) => s.set(s.current()),
  projectID: (s) => s.set(s.current()),
  checkoutRoot: (s) => s.set({ ...s.current(), checkoutRoot: "/matrix" }),
  hierarchy: (s) => s.set(s.current()),
  hierarchyRevision: (s) =>
    s.set({
      ...s.current(),
      hierarchyRevision: (s.current().hierarchyRevision ?? 0) + 1,
    }),
  title: (s) => s.set({ ...s.current(), title: s.pick(["A", "B"]) }),
  agent: (s) => s.set({ ...s.current(), agent: s.pick(["build", "plan"]) }),
  timeCreated: (s) => s.set(s.current()),
  timeUpdated: (s) =>
    s.set({ ...s.current(), timeUpdated: s.current().timeUpdated + 1 }),
  archived: (s) => s.set(s.current()),
  activity: (s) =>
    s.set({
      ...s.current(),
      activity: { completion: { pending: s.pick([[], ["helper"]]) } },
    }),
  status: (s) =>
    s.set({
      ...s.current(),
      status: s.current().status === "idle"
        ? "idle"
        : s.pick(["busy", "retry"]),
    }),
  activityAuthority: (s) =>
    s.set({ ...s.current(), activityAuthority: s.pick(["current", "stale"]) }),
  retry: (s) =>
    s.set({
      ...s.current(),
      retry: s.pick([undefined, { attempt: 1, message: "m", next: 1 }]),
    }),
  // A permission is asked, or settles (2.275's trigger).
  attention: (s) =>
    s.set({ ...s.current(), attention: asking(s.pick([0, 1, 2])) }),
} satisfies Record<keyof SessionMetadata, Event>;

/** Facts from outside the session's own stream. */
const outsideEvents = {
  reconnect: (s) => s.app.ledger.wake("host", crypto.randomUUID()),
  disconnect: (s) => {
    s.app.instances.default.connectionState = "reconnecting";
    s.app.ledger.wake("host", crypto.randomUUID());
  },
  connect: (s) => {
    s.app.instances.default.connectionState = "connected";
    s.app.ledger.wake("host", crypto.randomUUID());
  },
  admission: async (s) => {
    s.admissions.push(await enqueue(s.app, s.sessionID));
  },
  "effect-end": (s) => s.app.ledger.storageRecovered(),
  "other-session": (s) =>
    s.app.index.upsertMetadata(row(other(s), s.pick(["idle", "busy"]))),
} satisfies Record<string, Event>;

const events: [string, Event][] = [
  ...Object.entries(contentEvents),
  ...Object.entries(metadataEvents),
  ...Object.entries(outsideEvents),
];

/** Events that change native activity evidence may prompt one re-check of
 * the blocker; the port then reports it again without dispatch. */
const activityEvents = new Set([
  "activity",
  "status",
  "activityAuthority",
  "retry",
  "agent",
  "message.upsert",
  "message.remove",
]);

function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  return {
    next,
    pick<T>(values: readonly T[]): T {
      return values[Math.floor(next() * values.length)];
    },
  };
}

for (const kind of kinds) {
  test(`addendum 5 (${kind.name}): no dispatch or failure while blocked, then exactly one handoff`, async () => {
    const g = generator(2275 + kind.name.length);
    for (let sequence = 0; sequence < 24; sequence++) {
      const world: World = {
        busy: true,
        inbox: kind.delivery.queue === "native" && g.next() < 0.5,
        dispatched: [],
        attempts: 0,
      };
      await using app = await compose(kind, world);
      const sessionID = kind.sessionID;
      let current = row(
        sessionID,
        kind.indexIdleWhileBlocked ? "idle" : "busy",
      );
      app.index.upsertMetadata(current);
      const head = await enqueue(app, sessionID);
      app.start();
      await settle();
      // The first handoff learned the blocker; nothing reached native.
      const learned = world.attempts;
      assertEquals(learned, 1, `${kind.name}: one first handoff`);
      assertEquals(world.dispatched, []);
      const step: Step = {
        app,
        sessionID,
        current: () => current,
        set: (next) => {
          current = next;
          app.index.upsertMetadata(next);
        },
        admissions: [],
        pick: g.pick,
      };
      const trace: string[] = [];
      const length = 1 + Math.floor(g.next() * 10);
      for (let n = 0; n < length; n++) {
        const [name, event] = g.pick(events);
        trace.push(name);
        const before = world.attempts;
        await event(step);
        await settle();
        const label = `${kind.name}: ${trace.join(" -> ")}`;
        assertEquals(
          world.dispatched,
          [],
          `no dispatch while blocked: ${label}`,
        );
        assertEquals(app.failures, [], `no failure for a deferral: ${label}`);
        assert(
          world.attempts === before ||
            activityEvents.has(name) && world.attempts === before + 1,
          `no handoff without fresh activity evidence: ${label} (${before} -> ${world.attempts})`,
        );
        const state = app.store.get(sessionID, head)?.state;
        assertEquals(
          state?.phase,
          "waiting",
          `the prompt stays held: ${label} ${JSON.stringify(state)}`,
        );
      }
      // The blocker clears: native is quiet, and the index reports it.
      world.busy = false;
      world.inbox = false;
      app.instances.default.connectionState = "connected";
      step.set(row(sessionID, "busy"));
      step.set(row(sessionID, "idle"));
      await settle();
      const label = `${kind.name}: ${trace.join(" -> ")}`;
      assertEquals(
        world.dispatched[0],
        head,
        `the held prompt goes first: ${label}`,
      );
      assertEquals(
        world.dispatched.filter((id) => id === head).length,
        1,
        `exactly once: ${label}`,
      );
      // Its successors follow in order, each once (V1 hands one per idle).
      if (kind.delivery.queue === "native") {
        assertEquals(world.dispatched, [head, ...step.admissions], label);
      } else {
        assertEquals(
          world.dispatched,
          [head, ...step.admissions].slice(0, world.dispatched.length),
          label,
        );
      }
      assertEquals(app.failures, [], label);
    }
  });
}
