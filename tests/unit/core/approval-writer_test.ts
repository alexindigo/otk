// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  type OperationContext,
  OperationFailure,
  type PermissionRequest,
  type ServerFrame,
} from "@otk/protocol";
import {
  DurableStore,
  PermissionStore,
  requestReadProjections,
  type StoreQueries,
} from "@otk/store";
import { PermissionFeature } from "../../../core/features/approvals.ts";
import {
  policyReceipt,
  projectApprovalAcks,
  projectReceipt,
} from "../../../core/features/approval-writes.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import type { Commands, Config } from "./fixtures/approval-writer.ts";

const session = "tstv1-root";
const request: PermissionRequest = {
  id: "ask",
  sessionID: session,
  kind: "tool",
  title: "tool",
  patterns: [],
  alwaysPatterns: [],
  time: 1,
  detail: { kind: "generic", summary: "tool" },
};
const input = {
  sessionID: session,
  requestID: request.id,
  reply: "once" as const,
};
const choice = {
  sessionID: session,
  enabled: true,
  root: true,
  deleted: false,
  retirement: 0,
};
const activity = {
  session,
  requestID: request.id,
  request: JSON.stringify(request),
  reply: "once" as const,
  source: "manual" as const,
};

function reads(queries: StoreQueries) {
  return {
    approvals: new PermissionStore(queries),
    requests: requestReadProjections(queries),
  };
}
type Writer = DurableStore<Commands, ReturnType<typeof reads>, Config>;

async function withWriter(
  config: Omit<Config, "control">,
  run: (
    store: Writer,
    channel: BroadcastChannel,
    path: string,
  ) => Promise<void>,
  existing?: { path: string; channel: BroadcastChannel },
) {
  const statePath = existing?.path ?? await tempDir("approval-writer-");
  const channel = existing?.channel ?? new BroadcastChannel(
    `approval-writer-${crypto.randomUUID()}`,
  );
  using _closeChannel = existing
    ? undefined
    : { [Symbol.dispose]: () => channel.close() };
  let apply: ReturnType<typeof projectApprovalAcks>;
  const store = await DurableStore.open<
    Commands,
    ReturnType<typeof reads>,
    Config
  >({
    statePath,
    busyms: 0,
    config: { ...config, control: channel.name },
    workerURL: new URL("./fixtures/approval-writer.ts", import.meta.url),
    reads(queries) {
      const result = reads(queries);
      apply = projectApprovalAcks(result.approvals);
      return result;
    },
    apply(publication) {
      switch (publication.name) {
        case "permission.auto":
        case "permission.project.set":
        case "permission.clear":
        case "permission.activity.start":
        case "permission.activity.finish":
          return apply(publication);
      }
      return undefined;
    },
  });
  try {
    await run(store, channel, statePath);
  } finally {
    channel.postMessage("release");
    await store.close();
  }
}

function observeCommit(channel: BroadcastChannel): Promise<string> {
  const witness = Promise.withResolvers<string>();
  channel.addEventListener("message", ({ data }) => witness.resolve(data), {
    once: true,
  });
  return witness.promise;
}

function diskReads(db: DatabaseSync) {
  return reads({
    get: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
  });
}

async function receipt(store: Writer, method: string, intent_key: string) {
  const key = { principal: "user", client_id: "client", intent_key };
  const ts = Date.now();
  const issuedWindow = { id: `window-${intent_key}`, expires_at: ts + 300_000 };
  await store.execute({
    name: "requests.admit",
    input: {
      issuedWindow,
      record: {
        ...key,
        method,
        window_id: issuedWindow.id,
        fingerprint: "a".repeat(64),
        execution: "local",
        state: "queued",
        seq: 1,
        accepted_at: ts,
        updated_at: ts,
        retention_until: ts + 600_000,
        dispatched_at: null,
        owner_run: null,
        scope_session: session,
        scope_directory: null,
        scope_resource: null,
        progress_code: null,
        progress_completed: null,
        progress_total: null,
        receipt_kind: null,
        receipt_json: null,
        error_code: null,
        error_retry: null,
        error_field: null,
        diagnostic_id: null,
      },
    },
  });
  return { key, expectedSeq: 1 };
}

test("approval policy and receipt stay invisible before the same acknowledgement", async function policyCommitGate() {
  await withWriter(
    { hold: ["permission.auto"] },
    async (writer, channel, path) => {
      const fence = await receipt(writer, "permission.auto", "enable");
      const feature = new PermissionFeature(
        writer.read.approvals,
        new IndexStore(),
        undefined,
        undefined,
        writer,
      );
      const frames: ServerFrame[] = [];
      feature.listen((frame) => frames.push(frame));
      try {
        const committed = observeCommit(channel);
        const write = writer.execute({
          name: "permission.auto",
          input: { ...fence, ...choice },
        });
        assertEquals(
          await bounded(
            "policy commit",
            Promise.race([
              committed,
              write.then(() => "escaped"),
            ]),
          ),
          "permission.auto",
        );
        using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
        const disk = diskReads(db);
        const expected = { enabled: [session], revision: 1 };
        assertEquals(disk.approvals.sessionPolicy(session), true);
        assertEquals(
          policyReceipt.restore(disk.requests.get(fence.key)!),
          expected,
        );
        assertEquals(writer.read.approvals.sessionPolicy(session), undefined);
        assertEquals(writer.read.requests.get(fence.key)?.state, "queued");
        assertEquals(frames, []);
        channel.postMessage("release");
        assertEquals(
          (await bounded("policy ack", write)).value.value,
          expected,
        );
        assertEquals(
          policyReceipt.restore(writer.read.requests.get(fence.key)!),
          expected,
        );
        assertEquals(frames, [{
          t: "approvals",
          approvals: { ...expected, projectRevision: 0 },
        }]);
      } finally {
        feature.close();
      }
    },
  );
});

test("approval choices recheck project CAS, receipt ownership and retired root evidence inside the transaction", async function approvalTransactionRechecks() {
  await withWriter({ hold: [] }, async (writer) => {
    const project = {
      instance: "host",
      projectID: "p",
      expected: false,
      enabled: true,
    };
    const first = await receipt(writer, "permission.project.set", "project");
    await writer.execute({
      name: "permission.project.set",
      input: { ...project, ...first },
    });
    assertEquals(projectReceipt.restore(writer.read.requests.get(first.key)!), {
      enabled: true,
    });
    const stale = await receipt(
      writer,
      "permission.project.set",
      "stale-project",
    );
    await assertRejects(
      () =>
        writer.execute({
          name: "permission.project.set",
          input: { ...project, ...stale, enabled: false },
        }),
      Error,
      "setting changed elsewhere",
    );
    assertEquals(writer.read.requests.get(stale.key)?.state, "queued");
    assertEquals(writer.read.approvals.projectPolicy("host", "p"), true);
    await assertRejects(
      () =>
        writer.execute({
          name: "permission.auto",
          input: { ...stale, ...choice },
        }),
      Error,
      "Receipt does not match",
    );
    assertEquals(writer.read.approvals.sessionPolicy(session), undefined);
    await writer.execute({
      name: "permission.clear",
      input: { sessionID: session, retirement: 1 },
    });
    const fresh = await receipt(writer, "permission.auto", "fresh");
    await assertRejects(
      () =>
        writer.execute({
          name: "permission.auto",
          input: { ...fresh, ...choice },
        }),
      Error,
      "Session is no longer available",
    );
    const current = await writer.execute({
      name: "permission.auto",
      input: { ...fresh, ...choice, retirement: 1 },
    });
    assertEquals(current.value.value, { enabled: [session], revision: 2 });
  });
});

test("a failed approval policy COMMIT leaves the choice and terminal receipt unmodified", async function approvalRollback() {
  await withWriter(
    { hold: [], fail: "permission.auto" },
    async (writer, _channel, path) => {
      const fence = await receipt(writer, "permission.auto", "failed-choice");
      const observed: unknown[] = [];
      writer.read.approvals.listen((event) => observed.push(event));
      const rejection = await assertRejects(() =>
        writer.execute({
          name: "permission.auto",
          input: { ...fence, ...choice },
        }), Error);
      assertEquals(rejection.name, "WriterRejected");
      using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
      assertEquals(diskReads(db).approvals.sessionPolicy(session), undefined);
      assertEquals(diskReads(db).requests.get(fence.key)?.state, "queued");
      assertEquals(observed, []);
    },
  );
});

function operation(): OperationContext {
  const id = crypto.randomUUID();
  return {
    key: { clientID: id, window: id, key: id },
    signal: new AbortController().signal,
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
  };
}

function permissionFeature(writer: Writer, nativeReply: () => Promise<void>) {
  return new PermissionFeature(
    writer.read.approvals,
    new IndexStore(),
    {
      listPermissions: () => Promise.resolve([request]),
      replyPermission: nativeReply,
    },
    undefined,
    writer,
  );
}

test("approval reply waits for the journal start and finish acknowledgements", async function approvalNativeGate() {
  await withWriter({
    hold: ["permission.activity.start", "permission.activity.finish"],
  }, async (writer, channel, path) => {
    const observed: string[] = [];
    const feature = permissionFeature(writer, () => {
      assertEquals(
        writer.read.approvals.unconfirmed(session, request.id),
        true,
      );
      observed.push("native");
      return Promise.resolve();
    });
    feature.listen((frame) => {
      if (frame.t === "approval.activity") {
        observed.push(
          writer.read.approvals.list([session], undefined, 1)[0].outcome,
        );
      }
    });
    try {
      const start = observeCommit(channel);
      const reply = feature.reply(input, operation());
      assertEquals(
        await bounded(
          "start commit",
          Promise.race([start, reply.then(() => "escaped")]),
        ),
        "permission.activity.start",
      );
      using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
      assertEquals(
        diskReads(db).approvals.unconfirmed(session, request.id),
        true,
      );
      assertEquals(writer.read.approvals.list([session], undefined, 1), []);
      assertEquals(observed, []);
      await assertRejects(
        () => feature.reply(input, operation()),
        OperationFailure,
      );
      const finish = observeCommit(channel);
      channel.postMessage("release");
      assertEquals(
        await bounded(
          "finish commit",
          Promise.race([finish, reply.then(() => "escaped")]),
        ),
        "permission.activity.finish",
      );
      assertEquals(
        diskReads(db).approvals.confirmed(session, request.id),
        true,
      );
      assertEquals(writer.read.approvals.confirmed(session, request.id), false);
      assertEquals(observed, ["started", "native"]);
      channel.postMessage("release");
      await bounded("reply ack", reply);
      await assertRejects(
        () => feature.reply(input, operation()),
        OperationFailure,
      );
      assertEquals(observed, ["started", "native", "confirmed"]);
    } finally {
      feature.close();
    }
  });
});

for (
  const failure of [
    "permission.activity.start",
    "permission.activity.finish",
  ] as const
) {
  test(`${failure} rejected COMMIT never publishes uncommitted activity or retries native`, async function activityRollback() {
    await withWriter({ hold: [], fail: failure }, async (writer) => {
      let sent = 0;
      const feature = permissionFeature(writer, () => {
        sent++;
        return Promise.resolve();
      });
      const published: string[] = [];
      feature.listen((frame) => {
        if (frame.t === "approval.activity") published.push(frame.t);
      });
      try {
        assertEquals(
          (await assertRejects(() => feature.reply(input, operation()), Error))
            .name,
          "WriterRejected",
        );
        const failedStart = failure.endsWith(".start");
        assertEquals(sent, failedStart ? 0 : 1);
        assertEquals(published.length, failedStart ? 0 : 1);
        assertEquals(
          writer.read.approvals.unconfirmed(session, request.id),
          !failedStart,
        );
        if (!failedStart) {
          const error = await assertRejects(
            () => feature.reply(input, operation()),
            OperationFailure,
          );
          assertEquals(error.outcome, "unknown");
          assertEquals(sent, 1);
        }
      } finally {
        feature.close();
      }
    });
  });
}

test("the worker journal rejects competing starts and a lost start ack cannot dispatch", async function lostApprovalAck() {
  await withWriter(
    { hold: ["permission.activity.start"] },
    async (writer, channel, path) => {
      let sent = 0;
      const feature = permissionFeature(writer, () => {
        sent++;
        return Promise.resolve();
      });
      try {
        const commit = observeCommit(channel);
        const reply = feature.reply(input, operation());
        assertEquals(
          await bounded("journal commit", commit),
          "permission.activity.start",
        );
        const failed = assertRejects(() => reply, Error);
        writer.terminate();
        assertEquals((await failed).name, "WriterUnavailable");
        assertEquals(
          writer.read.approvals.unconfirmed(session, request.id),
          false,
        );
        assertEquals(sent, 0);
        using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
        const disk = diskReads(db);
        assertEquals(disk.approvals.unconfirmed(session, request.id), true);
      } finally {
        feature.close();
      }
    },
  );
  await withWriter({ hold: [] }, async (writer) => {
    const start = () =>
      writer.execute({
        name: "permission.activity.start",
        input: { activity, ancestors: [] },
      });
    assertEquals((await start()).value.state, "started");
    assertEquals((await start()).value, {
      state: "unconfirmed",
      approvals: [],
    });
    assertEquals(writer.read.approvals.list([session], undefined, 2).length, 1);
  });
});

test("after writer restart only the exact manual reply rejoins without changes", async function recoverManualJournal() {
  const path = await tempDir("approval-writer-recovery-");
  // The fixture control belongs to the test, not either worker generation.
  // Deno can retire the shared receiver after a last-channel close and reopen.
  const channel = new BroadcastChannel(
    `approval-recovery-${crypto.randomUUID()}`,
  );
  using _closeChannel = { [Symbol.dispose]: () => channel.close() };
  const fixture = { path, channel };
  function intentOwner(origin: string): string {
    return JSON.stringify([
      "permission-reply",
      "client",
      "intent",
      "window",
      origin,
    ]);
  }
  const owner = intentOwner("composer");
  const original = { ...activity, owner };
  const start = (writer: Writer) =>
    writer.execute({
      name: "permission.activity.start",
      input: { activity: original, ancestors: [] },
    });
  const stored = await (async () => {
    let result: Awaited<ReturnType<typeof start>>["value"] | undefined;
    await withWriter({ hold: [] }, async (writer) => {
      result = (await start(writer)).value;
      assertEquals(result.state, "started");
    }, fixture);
    if (result?.state !== "started") throw new Error("Missing initial journal");
    return result;
  })();
  await withWriter({ hold: [] }, async (writer) => {
    const before = writer.read.approvals.list([session], undefined, 2);
    assertEquals(before.length, 1);
    const published: unknown[] = [];
    writer.read.approvals.listen((event) => published.push(event));
    using disk = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
    const version = () => disk.prepare("PRAGMA data_version").get();
    const baseline = version();
    function recover(activity: Parameters<PermissionStore["start"]>[0]) {
      return writer.execute({
        name: "permission.activity.start",
        input: { activity, ancestors: [], recovering: true },
      });
    }
    assertEquals((await recover(original)).value, {
      state: "started",
      id: stored.id,
      approvals: [],
    });
    for (
      const other of [
        { ...original, reply: "reject" as const },
        { ...original, owner: intentOwner("dock") },
      ]
    ) {
      assertEquals((await recover(other)).value, {
        state: "unconfirmed",
        approvals: [],
      });
    }
    assertEquals(writer.read.approvals.list([session], undefined, 2), before);
    assertEquals(version(), baseline);
    assertEquals(published, []);
  }, fixture);
});
