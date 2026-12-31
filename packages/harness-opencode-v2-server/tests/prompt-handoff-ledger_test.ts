// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { callAction, V2Client } from "../client.ts";
import { V2Prompt } from "../prompt.ts";
import { promptHandoffFixture } from "../../../tests/support/prompt-handoff.ts";
import { bounded, test } from "../../../tests/support/resources.ts";

const id = "opcv2-ses_root", messageID = "msg_12345678901234567890";
async function composition(
  options: {
    changeBranchAtSwitch?: boolean;
    staged?: boolean;
    holdProvenance?: boolean;
    changeBranchAtDiscovery?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const provenance = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  let boundary = options.staged ? "msg_old" : undefined;
  let agent = "build";
  const scalar = () => ({
    id: "ses_root",
    title: "test",
    location: { directory: "/repo" },
    time: { created: 1, updated: boundary ? 3 : 2 },
    agent,
    model: options.changeBranchAtDiscovery
      ? undefined
      : { providerID: "fake", id: "model", variant: "high" },
    ...(boundary ? { revert: { messageID: boundary } } : {}),
  });
  const client = new V2Client(
    { endpoint: { url: "http://localhost:42" }, pid: 1, version: "2.2.6" },
    1000,
    new AbortController().signal,
    (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(`${init?.method} ${path}`);
      if (path.endsWith("/inbox")) {
        return Promise.resolve(Response.json({ data: [] }));
      }
      if (path.endsWith("/active")) {
        return Promise.resolve(Response.json({ data: {} }));
      }
      if (path === "/api/agent") {
        if (options.changeBranchAtDiscovery) boundary = "msg_catalog_race";
        return Promise.resolve(Response.json({
          data: [{
            id: "build",
            model: { providerID: "fake", id: "model", variant: "high" },
          }],
        }));
      }
      if (init?.method === "GET") {
        return Promise.resolve(Response.json({ data: scalar() }));
      }
      if (path.endsWith("/agent")) {
        agent = "plan";
        if (options.changeBranchAtSwitch) boundary = "msg_concurrent";
      }
      return Promise.resolve(
        path.endsWith("/prompt")
          ? Response.json({ data: { id: messageID } })
          : new Response(null, { status: 204 }),
      );
    },
    (_signal, lane) => {
      assertEquals(
        lane,
        "control",
        "Hosted send must not require digest admission",
      );
      return Promise.resolve(() => {});
    },
  );
  const prompt = new V2Prompt(() => client, undefined, undefined, async () => {
    entered.resolve();
    if (options.holdProvenance) await provenance.promise;
  });
  const application = await promptHandoffFixture({
    id,
    messageID,
    send: (input, call) =>
      callAction(
        call,
        (action) =>
          prompt.prompt({ ...input, messageID: input.messageID! }, action),
      ),
    async readSession(signal) {
      await client.read(
        (api) => api.session.get({ sessionID: "ses_root" }),
        signal,
        "control",
      );
      return {
        id,
        directory: "/repo",
        projectID: "project",
        archived: false,
        title: "test",
        time: { created: 1, updated: boundary ? 3 : 2 },
        ...(boundary
          ? {
            revert: {
              boundaryID: boundary,
              messageIDs: [boundary, "msg_tail"],
              files: [],
            },
          }
          : {}),
      };
    },
    async close() {
      provenance.resolve();
      await prompt.stop();
    },
  });
  return {
    ...application,
    calls,
    provenance,
    entered,
    setBranch() {
      boundary = "msg_concurrent";
    },
  };
}

test("2.432 ordinary hosted queue send shares one fresh scalar with the core pre-POST branch fence", async () => {
  const f = await composition();
  await f.send({
    agent: "build",
    model: { provider: "fake", model: "model" },
    variant: "high",
    selectionEdits: [],
  });
  await f.settled();
  assertEquals(f.calls, [
    "GET /api/session/ses_root",
    "POST /api/session/ses_root/prompt",
  ]);
  assertEquals(f.store.get(id, messageID)?.state.phase, "accepted");
});

test("2.432 selection mutation invalidates the scalar and a concurrent branch change prevents prompt POST", async () => {
  const f = await composition({ changeBranchAtSwitch: true });
  await f.send({ agent: "plan", selectionEdits: ["agent"] });
  await f.settled();
  assert(f.calls.includes("POST /api/session/ses_root/agent"));
  assert(!f.calls.includes("POST /api/session/ses_root/prompt"));
  assertEquals(f.store.get(id, messageID)?.state.phase, "waiting");
});

test("2.432 staged branch consent retains local custody and makes no native effect", async () => {
  const f = await composition({ staged: true });
  await f.send();
  await f.settled();
  assertEquals(f.calls.filter((call) => call.startsWith("POST")), []);
  assertEquals(f.store.get(id, messageID)?.state, {
    phase: "waiting",
    reason: "consent",
  });
  assert(f.store.get(id, messageID)?.blockedBoundary);
});

test("2.432 a branch appearing during durable provenance is read before POST, not hidden by an earlier snapshot", async () => {
  const f = await composition({ holdProvenance: true });
  await f.send();
  await bounded("provenance entered", f.entered.promise);
  assertEquals(
    f.calls,
    [],
    "The scalar must be acquired after durable preparation",
  );
  f.setBranch();
  f.provenance.resolve();
  await f.settled();
  assertEquals(f.calls.filter((call) => call.startsWith("POST")), []);
  assertEquals(f.store.get(id, messageID)?.state, {
    phase: "waiting",
    reason: "consent",
  });
});

test("2.432 selection discovery invalidates a snapshot even when no native switch is needed", async () => {
  const f = await composition({ changeBranchAtDiscovery: true });
  await f.send({
    model: { provider: "fake", model: "model" },
    variant: "high",
    selectionEdits: ["model", "variant"],
  });
  await f.settled();
  assert(f.calls.includes("GET /api/agent"));
  assertEquals(f.calls.filter((call) => call.startsWith("POST")), []);
  assertEquals(f.store.get(id, messageID)?.state, {
    phase: "waiting",
    reason: "consent",
  });
});

test("2.432 a slow hosted handoff logs its measured provenance stage once, without prompt content", async () => {
  let now = 0;
  const original = performance.now;
  performance.now = () => now;
  try {
    const f = await composition({ holdProvenance: true });
    await f.send();
    await bounded("durable provenance stage", f.entered.promise);
    now = 2001;
    f.provenance.resolve();
    await f.settled();
    await f.logged();
    assertEquals(f.diagnostics.length, 1);
    const diagnostic = JSON.parse(String(f.diagnostics[0]));
    assertEquals(diagnostic.report, "slow-prompt-handoff");
    assertEquals(diagnostic.sessionID, id);
    assertEquals(diagnostic.messageID, messageID);
    assertEquals(diagnostic.provenanceMs, 2001);
    assertEquals(diagnostic.totalMs, 2001);
    assert(!String(f.diagnostics[0]).includes("private prompt"));
    assertEquals(f.calls, [
      "GET /api/session/ses_root",
      "POST /api/session/ses_root/prompt",
    ]);
  } finally {
    performance.now = original;
  }
});
