// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  ClientFrame,
  FileFact,
  FormRequest,
  ProviderIntegration,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import {
  createProviderControls,
  createProviderWatchSubscription,
} from "../providers.ts";
import { classifyTaskImagesList, createTaskImages } from "../task-images.ts";
import { classifyFileFactSettlement, createFileFacts } from "../file-facts.ts";
import { createWelcomeEpochWaiters } from "../welcome-waiters.ts";
import { createTargets } from "../targets.ts";
import { createSigning, signingDefaultScope } from "../signing.ts";
import { createTranscripts } from "../transcripts.ts";
import { createServerResources } from "../server-resources.ts";
import { createIndex } from "../index.ts";
import { createState } from "../state.ts";
import {
  connectRequests,
  fixtureFailure,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";

const flush = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};

Deno.test("Item #6: provider controls await watch registration before initial tools/list reads and resubscribe after watch failure", async () => {
  const sent: Extract<ClientFrame, { t: "request" }>[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request") sent.push(frame);
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);

  const controls = createProviderControls(
    connection.rpc,
    createState,
    {},
    { externalTools: true },
  );
  const list = controls.list({ directory: "/repo" });
  const tools = controls.tools();

  try {
    // Trigger initial refreshes concurrently with watch startup.
    const rList = list.refresh();
    const rTools = tools.refresh();
    await flush();

    // Watch must be registered BEFORE providers.list / providers.tools fire.
    const watchReq = sent.find((f) => f.method === "providers.watch");
    assert(watchReq, "expected providers.watch request");
    assertEquals(
      sent.some((f) => f.method === "providers.list"),
      false,
      "providers.list must wait until providers.watch settles",
    );
    assertEquals(
      sent.some((f) => f.method === "providers.tools"),
      false,
      "providers.tools must wait until providers.watch settles",
    );

    // Watch fails transiently -> initial reads still settle, and next refresh re-subscribes watch!
    replyRequest(connection.rpc, watchReq, undefined, fixtureFailure());
    await flush();
    const listReq1 = sent.find((f) => f.method === "providers.list");
    const toolsReq1 = sent.find((f) => f.method === "providers.tools");
    assert(listReq1);
    assert(toolsReq1);
    replyRequest(connection.rpc, listReq1, [] as ProviderIntegration[]);
    replyRequest(connection.rpc, toolsReq1, []);
    await Promise.all([rList, rTools]);

    // Subsequent refresh must re-establish the failed providers.watch!
    sent.length = 0;
    const rList2 = list.refresh();
    await flush();
    const watchReq2 = sent.find((f) => f.method === "providers.watch");
    assert(
      watchReq2,
      "refresh after failed watch must re-establish providers.watch",
    );
    replyRequest(connection.rpc, watchReq2, null);
    await flush();
    const listReq2 = sent.find((f) => f.method === "providers.list");
    assert(listReq2);
    replyRequest(connection.rpc, listReq2, [] as ProviderIntegration[]);
    await rList2;
  } finally {
    list.dispose();
    tools.dispose();
    connection.rpc.close();
  }
});

Deno.test("Item #7b client: stale lower-revision forms.pending frame cannot overwrite newer live push", () => {
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = () => {};
  connection.subscribe = () => {};
  connectRequests(connection.rpc);

  const index = createIndex();
  const resources = createServerResources({
    index,
    sidecars: () => ({
      state: {
        list: [{
          id: "local",
          baseUrl: "http://example.test",
          label: "local",
          status: "connected",
          harness: "connected",
          capabilities: [],
          connectionVersion: 1,
        }],
      },
      subscribe: () => () => {},
      connection: () => connection,
      start() {},
      stop() {},
      add: () => Promise.resolve("local"),
      remove() {},
    }),
  });
  const transcripts = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
  });
  const form = (id: string): FormRequest => ({
    id,
    owner: { kind: "session", sessionID: "s1" },
    directory: "/repo",
    title: id,
    fields: [{ key: "ok", type: "boolean", title: "OK" }],
  });

  try {
    // Direct transcripts.receive must not write forms into RequestLifetimes (D2 single writer).
    transcripts.receive(
      "local",
      {
        t: "forms.pending",
        revision: 1,
        requests: [form("ignored-direct")],
      } as never,
      true,
    );
    assertEquals(connection.attention.forms("s1"), []);

    // Newer live push arrives first via ServerResources (revision 5).
    resources.receive(
      "local",
      {
        t: "forms.pending",
        revision: 5,
        requests: [form("new-form")],
      } as never,
    );
    assertEquals(
      connection.attention.forms("s1").map((f) => f.id),
      ["new-form"],
    );

    // Older snapshot arrives late (revision 3) -> MUST NOT overwrite revision 5!
    resources.receive(
      "local",
      {
        t: "forms.pending",
        revision: 3,
        requests: [form("old-form")],
      } as never,
    );
    assertEquals(
      connection.attention.forms("s1").map((f) => f.id),
      ["new-form"],
      "older forms.pending revision must not overwrite newer live push",
    );
  } finally {
    transcripts.stop();
    resources.stop();
    connection.rpc.close();
  }
});

Deno.test("Item #7c: task-images settles members([]) as empty and schedules coverage follow-up for complete:false", async () => {
  // Part 1: members([]) on fresh task-images must settle empty, not stay loading.
  const emptyModel = createTaskImages({
    read: () => Promise.resolve([]),
  });
  try {
    assertEquals(emptyModel.state.list.tag, "loading");
    await emptyModel.members([]);
    assertEquals(
      emptyModel.state.list.tag,
      "empty",
      "members([]) on fresh task-images must settle as empty",
    );
  } finally {
    emptyModel.dispose();
  }

  // Part 2: complete: false schedules a follow-up read without incidental index updates.
  let calls = 0;
  const followUpModel = createTaskImages({
    read: ({ sessions }) => {
      calls++;
      return Promise.resolve(
        sessions.map(({ id }) => ({
          id,
          complete: calls >= 2,
          count: calls >= 2 ? 1 : 0,
          items: calls >= 2
            ? [{
              source: "attached" as const,
              messageID: "m1",
              partID: "file:0",
              created: 1,
              name: "a.png",
              mime: "image/png",
            }]
            : [],
        })),
      );
    },
  });
  try {
    await followUpModel.load([{
      id: "s1",
      title: "S1",
      lamp: { state: "none" },
    }]);
    assertEquals(followUpModel.state.list.tag, "loading");
    // Wait for scheduled coverage follow-up (no incidental index update!).
    const deadline = Date.now() + 2000;
    while (
      followUpModel.state.list.tag === "loading" && Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assertEquals(
      calls,
      2,
      "must schedule a follow-up read when complete:false",
    );
    assertEquals(followUpModel.state.list.tag, "ready");
  } finally {
    followUpModel.dispose();
  }
});

Deno.test("Item #7d: file-facts distinguishes failed vs pending and retries mounted failed cells on reconnect", async () => {
  let fail = true;
  const queue = new Set<() => void>();
  const flushClock = async () => {
    const work = [...queue];
    queue.clear();
    for (const run of work) run();
    await flush();
  };
  const facts = createFileFacts(
    {
      call(_method, params) {
        if (fail) return Promise.reject(new Error("offline"));
        return Promise.resolve(
          params.paths.map((path): FileFact => ({
            path,
            status: "file",
            resolved: `/${path}`,
            size: 10,
            preview: "text",
          })),
        );
      },
    },
    {
      now: () => 0,
      schedule(run) {
        queue.add(run);
        return () => queue.delete(run);
      },
    },
    { diagnostic: () => {} },
  );

  try {
    const lease = facts.fact("s1", "src/app.ts");
    assertEquals(lease(), undefined);
    assertEquals(
      (lease as { status?: () => string }).status?.(),
      "pending",
    );

    await flushClock();
    // After RPC failure, lease() stays undefined for compatibility, but status() distinguishes failed!
    assertEquals(lease(), undefined);
    assertEquals(
      (lease as { status?: () => string }).status?.(),
      "failed",
      "failed file-fact lookup must be distinguished from pending",
    );

    // Reconnect retries mounted failed cells automatically!
    fail = false;
    (facts as { reconnect?: () => void }).reconnect?.();
    await flushClock();
    assertEquals(
      (lease as { status?: () => string }).status?.(),
      "ready",
    );
    assertEquals(lease()?.status, "file");
  } finally {
    facts.stop();
  }
});

Deno.test("Item #7e: targets and signing revision waiters settle across server welcome restarts", async () => {
  // Part 1: targets
  const upsertDeferred = Promise.withResolvers<{ revision: number }>();
  const targets = createTargets({
    connected: () => true,
    scopes: () => [],
    upsert: () => upsertDeferred.promise,
  });
  const providers = [
    {
      kind: "libvirt-local",
      label: "Libvirt",
      description: "Test libvirt provider",
      modes: ["static" as const],
      fields: [
        {
          key: "domain",
          title: "Domain",
          type: "string" as const,
          required: true,
        },
        {
          key: "workspace",
          title: "Workspace",
          type: "string" as const,
          required: true,
        },
      ],
      supportedCapabilities: {},
    },
  ];
  targets.receive({
    t: "targets",
    revision: 50,
    providers,
    targets: [],
    grants: [],
  });
  targets.editDraft({
    id: "vm-1",
    label: "VM 1",
  });
  targets.setFieldText("domain", "vm1");
  targets.setFieldText("workspace", "/w");
  let targetsSettled = false;
  const saveWork = targets.save().then(() => {
    targetsSettled = true;
  });
  upsertDeferred.resolve({ revision: 51 });
  await flush();
  assertEquals(targetsSettled, false);

  // Server restarts -> welcome resets epoch; new server starts at revision 1!
  targets.receive({ t: "welcome" } as never);
  targets.receive({
    t: "targets",
    revision: 1,
    providers,
    targets: [],
    grants: [],
  });
  await flush();
  assertEquals(
    targetsSettled,
    true,
    "targets.save() waiter must settle across server welcome restart",
  );
  await saveWork;
  assertEquals(targets.settings?.saving, false);
  targets.stop();

  // Part 2: signing
  const signingDeferred = Promise.withResolvers<{ revision: number }>();
  const signing = createSigning({
    connected: () => true,
    programLabel: () => undefined,
    accept: () => signingDeferred.promise,
  });
  signing.receive({
    t: "signing",
    revision: 50,
    installation: { id: "i1", label: "Host" },
    acceptPeers: false,
    sources: [],
    keys: [],
    peers: [],
    pool: [],
    policy: [{ scope: signingDefaultScope, setting: "inherit" }],
  });
  let signingSettled = false;
  const acceptWork = signing.accept(true).then(() => {
    signingSettled = true;
  });
  signingDeferred.resolve({ revision: 51 });
  await flush();
  assertEquals(signingSettled, false);

  signing.receive({ t: "welcome" } as never);
  signing.receive({
    t: "signing",
    revision: 1,
    installation: { id: "i1", label: "Host" },
    acceptPeers: true,
    sources: [],
    keys: [],
    peers: [],
    pool: [],
    policy: [{ scope: signingDefaultScope, setting: "inherit" }],
  });
  await flush();
  assertEquals(
    signingSettled,
    true,
    "signing.accept() waiter must settle across server welcome restart",
  );
  await acceptWork;
  assertEquals(signing.settings?.accept.pending, false);
  signing.stop();
});

Deno.test("Commit 3 named helpers enforce provider watch, task-images, file-facts, and welcome-epoch invariants", async () => {
  // createProviderWatchSubscription re-subscribes after failure
  let starts = 0;
  let released = 0;
  const failures: unknown[] = [];
  const controller = new AbortController();
  const watch = createProviderWatchSubscription(
    () => {
      starts++;
      return {
        result: starts === 1
          ? Promise.reject(new Error("watch failed"))
          : Promise.resolve(),
        release: () => released++,
      };
    },
    controller.signal,
    (cause) => failures.push(cause),
  );
  assertEquals(await watch.ensure(), false);
  assertEquals(failures.length, 1);
  assertEquals(await watch.ensure(), true);
  assertEquals(starts, 2);
  watch.dispose();
  assertEquals(released, 1);

  // classifyTaskImagesList settles empty and schedules bounded follow-ups
  assertEquals(classifyTaskImagesList([], 0, 5, 100), { kind: "empty" });
  assertEquals(
    classifyTaskImagesList(
      [{ complete: false, items: [] }],
      0,
      5,
      100,
    ),
    { kind: "follow-up", delayMs: 100 },
  );
  assertEquals(
    classifyTaskImagesList(
      [{ complete: false, items: [] }],
      5,
      5,
      100,
    ),
    { kind: "empty" },
  );

  // classifyFileFactSettlement distinguishes ready vs failed
  assertEquals(classifyFileFactSettlement(undefined, "a", false), "failed");
  assertEquals(
    classifyFileFactSettlement({ path: "a", status: "unknown" }, "a", false),
    "failed",
  );
  assertEquals(
    classifyFileFactSettlement({ path: "a", status: "file" }, "a", true),
    "ready",
  );

  // createWelcomeEpochWaiters settles pending waits on welcome epoch advance
  const waiters = createWelcomeEpochWaiters();
  const ep = waiters.epoch();
  const waiting = waiters.wait(ep, 10, 5);
  waiters.onWelcome();
  assertEquals(await waiting, false);
  assertEquals(await waiters.wait(ep, 10, 10), false);
  const ep2 = waiters.epoch();
  const waiting2 = waiters.wait(ep2, 2, 1);
  waiters.notify(2);
  assertEquals(await waiting2, true);
});
