// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  bounded,
  resources,
  tempDir,
  test,
} from "../../../tests/support/resources.ts";
import {
  legacyRecordStorage,
  testPluginRecords,
} from "../../../tests/support/record-storage.ts";
import { callAction, V2Client } from "../client.ts";
import { Messages } from "../messages.ts";
import {
  measureHandoffStage,
  promptPreflightSnapshot,
  V2Prompt,
} from "../prompt.ts";
import { V2RequestRetention } from "../request-retention.ts";
import { nativeApplied, selectionChanges } from "../selection.ts";
import type { NativeSession } from "../metadata.ts";
import type { Storage } from "@otk/contract";

const service = {
  endpoint: { url: "http://localhost:42" },
  pid: 1,
  version: "2.2.6",
};
const signal = () => new AbortController().signal;
const raw = {
  id: "ses_root",
  location: { directory: "/repo" },
  agent: "build",
  time: { created: 1, updated: 2 },
  model: { providerID: "fake", id: "model", variant: "high" },
} as NativeSession;

test("2.432 known inbox capability never single-flights unrelated session bodies", async () => {
  const held = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  const other = Promise.withResolvers<void>();
  const client = new V2Client(service, 1000, signal(), async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.includes("ses_slow")) {
      entered.resolve();
      await held.promise;
    }
    if (path.includes("ses_other")) other.resolve();
    return Response.json({ data: [{ id: path }] });
  });
  const messages = new Messages(() => client);
  await messages.inbox("opcv2-ses_warm", signal());
  const slow = messages.inbox("opcv2-ses_slow", signal());
  await entered.promise;
  const fast = messages.inbox("opcv2-ses_other", signal(), undefined, "send");
  try {
    await bounded(
      "other session reaches its inbox while slow is held",
      other.promise,
    );
    const result = await fast;
    assert(result.state === "available");
    assertEquals(result.items.map(({ id }) => id), [
      "/api/session/ses_other/inbox",
    ]);
  } finally {
    held.resolve();
    await Promise.allSettled([slow, fast]);
  }
});

test("2.432 send inbox, agent defaults and model defaults use control; ordinary readers keep interactive", async () => {
  const lanes: string[] = [];
  const client = new V2Client(service, 1000, signal(), (url) => {
    const path = new URL(String(url)).pathname;
    return Promise.resolve(
      Response.json({
        data: path.endsWith("/default")
          ? { providerID: "fake", id: "model" }
          : [],
      }),
    );
  }, (_signal, lane) => {
    lanes.push(lane);
    return Promise.resolve(() => {});
  });
  const messages = new Messages(() => client);
  await messages.inbox("opcv2-ses_root", signal(), undefined, "send");
  await nativeApplied(client, { ...raw, model: undefined }, undefined, "send");
  await selectionChanges(
    client,
    raw,
    { selectionEdits: ["variant"] },
    undefined,
    "send",
  );
  assertEquals(lanes, ["control", "control", "control", "control"]);
  lanes.length = 0;
  await messages.inbox("opcv2-ses_root", signal());
  await nativeApplied(client, { ...raw, model: undefined });
  await selectionChanges(
    client,
    raw,
    { selectionEdits: ["variant"] },
    undefined,
  );
  assertEquals(lanes, [
    "interactive",
    "interactive",
    "interactive",
    "interactive",
  ]);
});

test("2.432 actual changed-selection send bypasses a parked interactive admission", async () => {
  const calls: string[] = [], lanes: string[] = [];
  const client = new V2Client(service, 1000, signal(), (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init?.method} ${path}`);
    const data = path === "/api/session/ses_root"
      ? { ...raw, model: undefined }
      : path === "/api/session/active"
      ? {}
      : path === "/api/model/default"
      ? { providerID: "fake", id: "model" }
      : [];
    return Promise.resolve(
      init?.method === "GET"
        ? Response.json({ data })
        : path.endsWith("/prompt")
        ? Response.json({ data: { id: "msg_exact" } })
        : new Response(null, { status: 204 }),
    );
  }, (_signal, lane) => {
    lanes.push(lane);
    assertEquals(
      lane,
      "control",
      "Send must not wait for digest interactive admission",
    );
    return Promise.resolve(() => {});
  });
  await new V2Prompt(() => client).prompt({
    sessionID: "opcv2-ses_root",
    messageID: "msg_exact",
    mode: "normal",
    delivery: "queue",
    model: { provider: "fake", model: "other" },
    selectionEdits: ["model", "variant"],
    parts: [{ kind: "text", text: "test" }],
  });
  assert(calls.includes("GET /api/agent"));
  assert(calls.includes("GET /api/model/default"));
  assert(calls.includes("GET /api/session/ses_root/inbox"));
  assertEquals(calls.at(-1), "POST /api/session/ses_root/prompt");
  assert(lanes.length > 3);
});

test("2.432 durable submission provenance and native POST bypass a held unrelated retained-history operation", async () => {
  const root = await tempDir("v2-fast-submission-");
  let db = testPluginRecords(root);
  resources().defer("submission database", () => db.close());
  const port = legacyRecordStorage(db.store.scope("opencode-v2-server"));
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const owner = new V2RequestRetention(() => ({
    ...port,
    async scan(input, call) {
      if (input.prefix?.includes("slow")) {
        entered.resolve();
        await release.promise;
      }
      return port.scan(input, call);
    },
  }));
  await owner.initialize();
  const background = owner.page("slow", undefined, 1);
  await entered.promise;
  const posted = Promise.withResolvers<void>();
  const client = new V2Client(service, 1000, signal(), (_url, init) => {
    if (init?.method === "GET") {
      return Promise.resolve(Response.json({ data: raw }));
    }
    posted.resolve();
    return Promise.resolve(Response.json({ data: { id: "msg_exact" } }));
  });
  const prompt = new V2Prompt(
    () => client,
    undefined,
    undefined,
    (id, message, origin) => owner.submission(id, message, origin),
  );
  const send = callAction({
    signal: signal(),
    operation: {
      intent: "msg_exact",
      origin: "api",
      beforeEffect: () => Promise.resolve(),
      checkpoint: () => Promise.resolve(),
      progress() {},
      wait: ({ until }) => until,
    },
  }, (operation) =>
    prompt.prompt({
      sessionID: "opcv2-ses_root",
      messageID: "msg_exact",
      mode: "normal",
      delivery: "queue",
      parts: [{ kind: "text", text: "test" }],
    }, operation));
  try {
    await bounded(
      "prompt POST independent of retained-history tail",
      posted.promise,
    );
    await send;
    assertEquals(
      await owner.submittedOrigin("opcv2-ses_root", "msg_exact"),
      "api",
    );
  } finally {
    release.resolve();
    await Promise.allSettled([background, send]);
    await owner.close();
  }
  await db.close();
  db = testPluginRecords(root);
  const reopenedPort = legacyRecordStorage(
    db.store.scope("opencode-v2-server"),
  );
  const reopened = new V2RequestRetention(() => reopenedPort);
  await reopened.initialize();
  assertEquals(
    await reopened.submittedOrigin("opcv2-ses_root", "msg_exact"),
    "api",
  );
  assertEquals(
    await reopened.submittedOrigin("opcv2-ses_other", "msg_exact"),
    undefined,
  );
  await reopened.observe({
    sessionID: "legacy",
    id: "submission:msg_old",
    request: { origin: "palette" },
  });
  assertEquals(await reopened.submittedOrigin("legacy", "msg_old"), "palette");
  await reopened.remove("opcv2-ses_root");
  assertEquals(
    await reopened.submittedOrigin("opcv2-ses_root", "msg_exact"),
    undefined,
  );
  await reopened.close();
});

test("2.432 provenance write failure prevents prompt POST and remains observable", async () => {
  const calls: string[] = [], timings: string[] = [];
  const failure = new Error("provenance unavailable");
  const client = new V2Client(service, 1000, signal(), (url) => {
    calls.push(new URL(String(url)).pathname);
    return Promise.resolve(Response.json({ data: raw }));
  });
  const prompt = new V2Prompt(
    () => client,
    undefined,
    undefined,
    () => Promise.reject(failure),
  );
  const caught = await assertRejects(() =>
    prompt.prompt({
      sessionID: "opcv2-ses_root",
      messageID: "msg_exact",
      mode: "normal",
      delivery: "queue",
      parts: [{ kind: "text", text: "test" }],
    }, {
      signal: signal(),
      key: { key: "msg_exact", origin: "composer" },
      beforeEffect: () => Promise.resolve(),
      checkpoint: () => Promise.resolve(),
      progress() {},
      handoffTiming(stage) {
        timings.push(stage);
      },
    })
  );
  assertEquals(caught, failure);
  assertEquals(calls, []);
  assert(timings.includes("provenanceMs"));
});

test("2.432 staged provenance persists when storage becomes available and storage errors are not swallowed", async () => {
  const root = await tempDir("v2-staged-provenance-");
  const db = testPluginRecords(root);
  resources().defer("staged provenance database", () => db.close());
  let storage: Storage | undefined = undefined;
  const owner = new V2RequestRetention(() => storage);
  await owner.submission("session", "message", "palette");
  await owner.initialize();
  assertEquals(await owner.submittedOrigin("session", "message"), "palette");
  storage = legacyRecordStorage(db.store.scope("opencode-v2-server"));
  await owner.initialize();
  await owner.close();
  const reopened = new V2RequestRetention(() => storage);
  await reopened.initialize();
  assertEquals(await reopened.submittedOrigin("session", "message"), "palette");
  const failure = new Error("durable batch failed");
  const failing = new V2RequestRetention(() => ({
    ...storage!,
    batch: () => Promise.reject(failure),
  }));
  assertEquals(
    await assertRejects(() => failing.submission("session", "next", "api")),
    failure,
  );
  await failing.close();
  await reopened.close();
});

test("2.432 scalar snapshots contain no prompt or native metadata, and stage timing includes failures", async () => {
  assertEquals<unknown>(promptPreflightSnapshot(raw), {
    id: "opcv2-ses_root",
    workspace: { kind: "directory", path: "/repo" },
    title: "",
    created: 1,
    updated: 2,
  });
  const times = [2, 7, 10, 19], seen: unknown[] = [];
  const operation = {
    signal: signal(),
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
    progress() {},
    handoffTiming(stage: string, ms: number) {
      seen.push([stage, ms]);
    },
  };
  assertEquals(
    await measureHandoffStage(
      operation,
      "selectionMs",
      () => Promise.resolve("ok"),
      () => times.shift()!,
    ),
    "ok",
  );
  await assertRejects(() =>
    measureHandoffStage(
      operation,
      "postMs",
      () => Promise.reject(new Error("post")),
      () => times.shift()!,
    )
  );
  assertEquals(seen, [["selectionMs", 5], ["postMs", 9]]);
});
