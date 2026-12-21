// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assert, assertEquals } from "@std/assert";
import { createApprovals, type InboxRpc } from "@otk/client";
import { approvalPolicy, draftApprovalPolicy } from "../approvals.ts";
import type { RequestOptions } from "../requests.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import type {
  PermissionActivity,
  PermissionActivityPage,
  ServerFrame,
} from "@otk/protocol";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const welcome: ServerFrame = {
  requests: fixtureRequests(),
  messages: {
    bridgepages: 4,
    coolms: 300000,
    recoveryconcurrency: 2,
    recoverypending: 128,
    preloadms: 30000,
    concurrency: 4,
    replayops: 128,
    replaybytes: 4194304,
    prefetchms: 300000,
    prefetchbytes: 67108864,
    retryms: 1000,
  },
  t: "welcome",
  protocol: 13,
  sidecar: {
    version: "test",
    build: "test",
    instance: "test",
    harness: { kind: "test", version: "1", url: "http://127.0.0.1" },
  },
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const enabledBy = (id: string) => ({
  id,
  scope: "session" as const,
  enabled: true,
});

Deno.test("a draft can explicitly ask or accept while its project policy is unresolved", () => {
  const preview = {
    tag: "ready",
    value: {
      ready: false,
      effective: false,
      projectEnabled: null,
      unresolved: "The native project is unavailable.",
    },
  } as const;
  assertEquals(draftApprovalPolicy(preview), {
    ready: false,
    on: false,
    selected: null,
    unresolved: "The native project is unavailable.",
  });
  for (const choice of [true, false]) {
    assertEquals(draftApprovalPolicy(preview, choice), {
      ready: true,
      on: choice,
      selected: choice,
    });
  }
});

Deno.test("a placement receipt supplies policy until the scoped publication and cannot overwrite it", () => {
  const model = createApprovals({
    call: () => Promise.reject(new Error("Unexpected policy request")),
  }, () => undefined);
  try {
    assert(
      "adoptCreatedPolicy" in model &&
        typeof model.adoptCreatedPolicy === "function",
    );
    const receipt = { selected: true, effective: true, projectEnabled: null };
    model.adoptCreatedPolicy("created", receipt);
    assertEquals(model.policy("created"), { on: true, selected: true });
    model.receive({
      t: "approvals",
      approvals: { enabled: [], revision: 1, decisions: {} },
    });
    assertEquals(model.policy("created"), { on: true, selected: true });
    model.receive({
      t: "approvals",
      approvals: {
        enabled: [],
        revision: 2,
        decisions: { created: { ...enabledBy("created"), enabled: false } },
      },
    });
    model.adoptCreatedPolicy("created", receipt);
    assertEquals(model.policy("created"), { on: false, selected: false });
  } finally {
    model.stop();
  }
});

Deno.test("approval resource follows authoritative policy, coalesces activity and rejects stale reads and RPC acknowledgements", async () => {
  const reads: {
    method: string;
    params: unknown;
    value: ReturnType<typeof deferred<unknown>>;
  }[] = [];
  const rpc: InboxRpc = {
    call: ((method: string, params: unknown) => {
      const value = deferred<unknown>();
      reads.push({ method, params, value });
      return value.promise;
    }) as InboxRpc["call"],
  };
  const model = createApprovals(
    rpc,
    (id) => id === "child" ? { parentID: "root" } : undefined,
  );
  model.receive(welcome);
  model.receive({
    t: "approvals",
    approvals: {
      enabled: ["root"],
      revision: 1,
      decisions: { root: enabledBy("root"), child: enabledBy("root") },
    },
  });
  assertEquals(model.owner("child"), "root");
  assertEquals(model.owner("outside"), undefined);
  model.retainActivity("root");
  const first = model.loadActivity("root"), joined = model.loadActivity("root");
  assertEquals(first, joined);
  await tick();
  assertEquals(reads.length, 1);
  model.receive({
    t: "approvals",
    approvals: {
      enabled: ["root"],
      revision: 2,
      decisions: { root: enabledBy("root"), child: enabledBy("root") },
    },
  });
  model.receive({ t: "approval.activity", sessions: ["root", "child"] });
  reads[0].value.resolve({ entries: [], before: 20 });
  await tick();
  assertEquals(reads.length, 2);
  const activity: PermissionActivity = {
    id: 1,
    time: 1,
    source: "auto",
    reply: "once",
    outcome: "confirmed",
    request: {
      id: "permission",
      sessionID: "root",
      kind: "bash",
      title: "bash",
      patterns: ["printf exact"],
      alwaysPatterns: [],
      options: standardPermissionOptions,
      time: 1,
      detail: { kind: "bash", command: "printf exact" },
    },
  };
  reads[1].value.resolve({ entries: [activity], before: 10 });
  await first;
  assertEquals(model.state.activity.value?.before, 10);
  assertEquals(
    model.activityFor("new").value,
    undefined,
    "A replacement session cannot render the previous session's page while its selection effect is pending",
  );
  await model.selectActivity("root");
  await tick();
  assertEquals(
    reads.length,
    2,
    "Reactive selection re-delivery must not create another resource read",
  );
  model.setAuto("root", false);
  assertEquals(model.policy("root").requested, { choice: false, on: false });
  assertEquals(model.owner("root"), "root", "No optimistic policy mutation");
  await tick();
  model.receive({ t: "approvals", approvals: { enabled: [], revision: 4 } });
  reads[2].value.resolve({ enabled: ["root"], revision: 3 });
  await tick();
  assertEquals(
    model.owner("root"),
    undefined,
    "Older RPC result cannot override a newer broadcast",
  );
  await tick();
  void model.loadActivity("root");
  await tick();
  const stale = reads.at(-1)!;
  model.receive(welcome);
  model.receive({
    t: "approvals",
    approvals: {
      enabled: ["other"],
      revision: 0,
      decisions: { other: enabledBy("other") },
    },
  });
  await tick();
  const current = reads.at(-1)!;
  stale.value.resolve({ entries: [], before: 999 });
  current.value.resolve({ entries: [] });
  await tick();
  assertEquals(model.state.activity.value?.before, undefined);
  assertEquals(model.owner("other"), "other");
  model.stop();
});

Deno.test("shield projects requested appearance for all three choices", () => {
  const root = "tstv1-root";
  const snapshot = {
    enabled: [root],
    revision: 1,
    decisions: { [root]: enabledBy(root) },
    projectFallbacks: { [root]: false },
  };
  assertEquals(approvalPolicy(snapshot, root).requested, undefined);
  for (
    const [choice, on] of [[true, true], [false, false], [null, false]] as const
  ) {
    assertEquals(approvalPolicy(snapshot, root, choice), {
      on: true,
      selected: true,
      requested: { choice, on },
    });
  }
  snapshot.projectFallbacks[root] = true;
  assertEquals(approvalPolicy(snapshot, root, null).requested, {
    choice: null,
    on: true,
  });
});

Deno.test("shield restores an unsaved choice by original identity or settles from the first proof", async () => {
  const root = "tstv1-root";
  for (const alreadySaved of [false, true]) {
    const local = new Map<string, string>();
    const storage = {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => local.set(key, value),
      removeItem: (key: string) => local.delete(key),
    } as unknown as Storage;
    const intent = { clientID: "tab", key: "my-choice" };
    const sent: RequestOptions[] = [];
    const calls: PromiseWithResolvers<unknown>[] = [];
    const failures: unknown[] = [];
    const rpc = {
      call: ((method: string, params: unknown, options: RequestOptions) => {
        assertEquals([method, params], ["permission.auto", {
          sessionID: root,
          enabled: true,
        }]);
        assertEquals(local.size, 1, "storage is written before transport");
        sent.push(options);
        options.choice?.dispatched({
          window: "original-window",
          principal: "A",
        });
        const call = Promise.withResolvers<unknown>();
        calls.push(call);
        return call.promise;
      }) as InboxRpc["call"],
    };
    const make = () =>
      createApprovals(rpc, () => ({}), undefined, undefined, {
        storage,
        key: "fixture",
        clientID: "tab",
        principal: () => "A",
        intent: () => intent,
        failed: (_id, cause) => failures.push(cause),
      });
    const frame = (enabled: boolean): ServerFrame => {
      return {
        t: "approvals",
        approvals: {
          enabled: enabled ? [root] : [],
          revision: enabled ? 2 : 1,
          decisions: {
            [root]: enabled
              ? enabledBy(root)
              : { scope: "default", enabled: false },
          },
          projectFallbacks: { [root]: false },
        },
      };
    };
    const first = make();
    first.receive(welcome);
    first.receive(frame(false));
    first.setAuto(root, true);
    assertEquals(first.policy(root).requested, { choice: true, on: true });
    assertEquals(sent.length, 0);
    await tick();
    assertEquals(sent.length, 1);
    first.stop();
    const next = make();
    next.receive(welcome);
    next.receive(frame(alreadySaved));
    await tick();
    if (alreadySaved) assertEquals(sent.length, 1);
    else {
      assertEquals(next.policy(root).requested, { choice: true, on: true });
      assertEquals(sent.length, 2);
      assertEquals(sent[1].intent, intent);
      assertEquals(sent[1].choice?.admission, {
        window: "original-window",
        principal: "A",
      });
      calls[1].resolve({ enabled: [root], revision: 2 });
      await tick();
      assertEquals(next.policy(root).requested, { choice: true, on: true });
      next.receive(frame(true));
    }
    assertEquals(next.policy(root), { on: true, selected: true });
    assertEquals(local.size, 0);
    assertEquals(failures, []);
    next.stop();
  }
});

Deno.test("activity invalidation is family-scoped and independent of policy revision", async () => {
  let reads = 0;
  const model = createApprovals({
    call: (() => {
      reads++;
      return Promise.resolve({ entries: [] });
    }) as InboxRpc["call"],
  }, () => undefined);
  model.receive({ t: "approvals", approvals: { enabled: [], revision: 0 } });
  model.retainActivity("selected");
  await model.selectActivity("selected");
  model.receive({
    t: "approval.activity",
    sessions: ["other", "other-helper"],
  });
  model.receive({
    t: "approvals",
    approvals: { enabled: ["other"], revision: 1 },
  });
  await tick();
  assertEquals(
    reads,
    1,
    "unrelated activity and policy cannot refetch the selected family",
  );
  model.receive({ t: "approval.activity", sessions: ["selected", "helper"] });
  await tick();
  assertEquals(reads, 2);
  assertEquals(model.state.snapshot.revision, 1);
  model.stop();
});

Deno.test("permission activity is empty only after an answer and Retry reuses the failed cursor", async () => {
  const requests: unknown[] = [];
  let response: () => Promise<PermissionActivityPage> = () =>
    Promise.resolve({ entries: [], before: 7 });
  const model = createApprovals({
    call: ((_method: string, params: unknown) => {
      requests.push(params);
      return response();
    }) as InboxRpc["call"],
  }, () => undefined);
  try {
    assertEquals(model.activityFor("a").tag, "loading");
    model.retainActivity("a");
    model.receive({ t: "approvals", approvals: { enabled: [], revision: 1 } });
    await model.loadActivity("a");
    assertEquals(model.activityFor("a").tag, "empty");
    response = () => Promise.reject(new Error("page refused"));
    await model.loadActivity("a", true);
    const failed = model.activityFor("a");
    assert(failed.tag === "failed");
    const retry = failed.cause.action;
    assert(retry);
    response = () => Promise.resolve({ entries: [] });
    await retry.run();
    assertEquals(requests, [{ sessionID: "a" }, { sessionID: "a", before: 7 }, {
      sessionID: "a",
      before: 7,
    }]);
  } finally {
    model.stop();
  }
});

Deno.test("approval activity paging uses strict server cursors and session replacement cannot publish old activity", async () => {
  const pending: ReturnType<typeof deferred<PermissionActivityPage>>[] = [],
    params: unknown[] = [];
  const model = createApprovals({
    call: ((_method: string, input: unknown) => {
      params.push(input);
      const value = deferred<PermissionActivityPage>();
      pending.push(value);
      return value.promise;
    }) as InboxRpc["call"],
  }, () => undefined);
  model.receive({ t: "approvals", approvals: { enabled: [], revision: 1 } });
  model.retainActivity("old");
  const old = model.loadActivity("old");
  await tick();
  model.retainActivity("new");
  const next = model.loadActivity("new");
  await tick();
  const entry = (id: number, sessionID: string): PermissionActivity => ({
    id,
    time: 1,
    source: "auto",
    reply: "once",
    outcome: "confirmed",
    request: {
      id: String(id),
      sessionID,
      kind: "bash",
      title: "bash",
      patterns: ["printf exact"],
      alwaysPatterns: [],
      options: standardPermissionOptions,
      time: 1,
      detail: { kind: "bash", command: "printf exact" },
    },
  });
  pending[0].resolve({ entries: [entry(999, "old")], before: 999 });
  await old;
  pending[1].resolve({ entries: [entry(42, "new")], before: 42 });
  await next;
  assertEquals(model.state.activity.sessionID, "new");
  const more = model.loadActivity("new", true);
  await tick();
  assertEquals(params.at(-1), { sessionID: "new", before: 42 });
  pending[2].resolve({ entries: [entry(1, "new")] });
  await more;
  assertEquals(model.state.activity.value?.before, undefined);
  assertEquals(model.state.activity.value?.entries.map((entry) => entry.id), [
    42,
    1,
  ]);
  model.stop();
});
