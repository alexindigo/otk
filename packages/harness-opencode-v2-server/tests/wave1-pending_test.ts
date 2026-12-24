// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { PendingObservation } from "../pending-facts.ts";
import type { V2Client } from "../client.ts";
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { locationKey, V2Pending } from "../pending.ts";

Deno.test("V2 2a & A6: single canonical kind, compatibility flip, uncertain() freshness, and publishOwners replay", async () => {
  const events: PendingObservation[] = [];
  const pending = new V2Pending(
    () => undefined!,
    () => undefined,
    (_id, op) => events.push(op),
  );
  const loc = { directory: "/repo" };
  const questionForm = {
    id: "q_1",
    sessionID: "ses_1",
    title: "Ask",
    metadata: { kind: "question" },
    fields: [{ key: "q0", type: "string" }],
  };
  pending.acceptForm(loc, questionForm);
  assertEquals(events.map((op) => op.op), ["question.upsert"]);
  assertEquals(await pending.forms.list(), []);
  assertEquals(
    (await pending.questions.listQuestions("opcv2-ses_1")).map((q) => q.id),
    ["q_1"],
  );
  pending.acceptPermission(loc, {
    id: "p_1",
    sessionID: "ses_1",
    action: "read",
    resources: ["README.md"],
  });

  // Flip compatibility question -> regular form emits question.remove + form.upsert.
  events.length = 0;
  pending.acceptForm(loc, {
    id: "q_1",
    sessionID: "ses_1",
    title: "Regular",
    fields: [{ key: "ok", type: "boolean" }],
  });
  assertEquals(events.map((op) => op.op), ["question.remove", "form.upsert"]);
  assertEquals(await pending.questions.listQuestions("opcv2-ses_1"), []);
  assertEquals((await pending.forms.list()).map((f) => f.id), ["q_1"]);

  // Flip back regular form -> compatible question emits form.remove + question.upsert.
  events.length = 0;
  pending.acceptForm(loc, questionForm);
  assertEquals(events.map((op) => op.op), ["form.remove", "question.upsert"]);

  // uncertain() emits fresh=false for BOTH permission and question without resurrection on replay.
  events.length = 0;
  pending.uncertain();
  assertEquals(
    events.map((op) => [
      op.op,
      op.op === "permission.upsert" || op.op === "question.upsert"
        ? op.fresh
        : undefined,
    ]),
    [
      ["permission.upsert", false],
      ["question.upsert", false],
    ],
  );
  const pulledPerms = await pending.contract.permissions.list(
    { id: "opcv2-ses_1" as import("@otk/contract").SessionID },
    { signal: new AbortController().signal },
  );
  assertEquals(pulledPerms.items[0].fresh, false);

  events.length = 0;
  pending.publishOwners(new Set(["opcv2-ses_1"]), () => loc);
  assertEquals(
    events.map((op) => [
      op.op,
      op.op === "permission.upsert" || op.op === "question.upsert"
        ? op.fresh
        : undefined,
    ]),
    [
      ["permission.upsert", false],
      ["question.upsert", false],
    ],
  );
});

Deno.test("V2 B1: multi-workspace directory collision does not remove or tombstone live requests", async () => {
  const pending = new V2Pending(
    () => undefined!,
    () => undefined,
    () => {},
  );
  const ws1 = { directory: "/repo", workspaceID: "ws1" };
  const ws2 = { directory: "/repo", workspaceID: "ws2" };
  const perm = {
    id: "perm_1",
    sessionID: "ses_1",
    action: "read",
    resources: ["a.ts"],
  };
  const form: Parameters<V2Pending["replaceForms"]>[1][number] = {
    id: "frm_1",
    sessionID: "ses_1",
    title: "Confirm",
    fields: [{ key: "ok", type: "boolean" }],
  };
  pending.replacePermissions(ws1, [perm]);
  pending.replaceForms(ws1, [form]);
  pending.replacePermissions(ws2, []);
  pending.replaceForms(ws2, []);
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-ses_1")).map((r) => r.id),
    ["perm_1"],
  );
  assertEquals((await pending.forms.list()).map((r) => r.id), ["frm_1"]);

  // Absence from ws1's own inventory removes without tombstoning in #settled.
  pending.replacePermissions(ws1, []);
  pending.replaceForms(ws1, []);
  assertEquals(pending.settled("permission", "perm_1"), false);
  assertEquals(pending.settled("form", "frm_1"), false);
  pending.replacePermissions(ws1, [perm]);
  pending.replaceForms(ws1, [form]);
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-ses_1")).map((r) => r.id),
    ["perm_1"],
  );
  assertEquals((await pending.forms.list()).map((r) => r.id), ["frm_1"]);
});

Deno.test("V2 B2 & B6: inventory raw wins over unlocated, lazy resolveLocation repairs reply, clear() drops locations", async () => {
  let replied = 0;
  const client = {
    effect: (run: (api: unknown) => Promise<void>) =>
      run({
        permission: {
          reply: () => {
            replied++;
            return Promise.resolve();
          },
        },
      }),
  } as unknown as V2Client;
  const resolvedCalls: string[] = [];
  const pending = new V2Pending(
    () => client,
    () => undefined,
    () => {},
    () => {},
    () => {},
    () => {},
    () => client,
    () => {},
    (nativeID) => {
      resolvedCalls.push(nativeID);
      return Promise.resolve({ directory: "/repo" });
    },
  );
  pending.acceptPermission(undefined, {
    id: "perm_old",
    sessionID: "ses_1",
    action: "read",
    resources: ["old.ts"],
  });
  // Fresher inventory must win over older #unlocated payload.
  pending.replacePermissions({ directory: "/repo" }, [{
    id: "perm_old",
    sessionID: "ses_1",
    action: "read",
    resources: ["fresh.ts"],
  }]);
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-ses_1"))[0].patterns,
    ["fresh.ts"],
  );

  // Reply to an unlocated permission lazily resolves its location and succeeds.
  pending.acceptPermission(undefined, {
    id: "perm_lazy",
    sessionID: "ses_2",
    action: "read",
    resources: ["lazy.ts"],
  });
  await pending.permissions.replyPermission({
    sessionID: "opcv2-ses_2",
    requestID: "perm_lazy",
    optionId: "once",
  });
  assertEquals(resolvedCalls, ["ses_2"]);
  assertEquals(replied, 1);

  // B6: clear() clears retained #locations.
  pending.retainLocations(new Set([locationKey({ directory: "/only" })]));
  pending.clear();
  pending.acceptPermission({ directory: "/other" }, {
    id: "perm_after_clear",
    sessionID: "ses_3",
    action: "read",
    resources: ["x.ts"],
  });
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-ses_3")).map((r) => r.id),
    ["perm_after_clear"],
  );
});

Deno.test("V2: an inventory read before a live request supplies its location, never older content", async () => {
  const pending = new V2Pending(() => undefined!, () => undefined, () => {});
  const location = { directory: "/repo", workspaceID: "ws2" };
  const permission = (resource: string) => ({
    id: "perm_1",
    sessionID: "ses_1",
    action: "read",
    resources: [resource],
  });
  const form = (
    title: string,
  ): Parameters<V2Pending["replaceForms"]>[1][0] => ({
    id: "frm_1",
    sessionID: "ses_1",
    title,
    fields: [{ key: "ok", type: "boolean" }],
  });
  const since = pending.arrivals;
  pending.acceptPermission(undefined, permission("new.ts"));
  pending.acceptForm(undefined, form("New"));
  pending.replacePermissions(
    location,
    [permission("old.ts")],
    undefined,
    since,
  );
  pending.replaceForms(location, [form("Old")], undefined, since);
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-ses_1"))[0].patterns,
    ["new.ts"],
  );
  assertEquals((await pending.forms.list())[0].title, "New");
  assertEquals([...pending.unlocatedOwners()], []);
  assertEquals([...pending.routes()].map((row) => row.workspaceID), [
    "ws2",
    "ws2",
  ]);
});

Deno.test("V2: a verified reply reads a location that only a later inventory loaded", async () => {
  const location = { directory: "/repo", workspaceID: "ws2" };
  const raw = {
    id: "perm_1",
    sessionID: "ses_1",
    action: "read",
    resources: ["a.ts"],
  };
  const reads: unknown[] = [];
  const client = {
    effect: () => Promise.resolve(),
    read: (run: (api: unknown) => Promise<unknown>) =>
      run({
        permission: {
          request: {
            list: (input: unknown) => {
              reads.push(input);
              return Promise.resolve({ data: [raw] });
            },
          },
        },
      }),
  } as unknown as V2Client;
  const pending = new V2Pending(() => client, () => undefined, () => {});
  pending.retainLocations(
    new Set([locationKey({ directory: "/repo", workspaceID: "ws1" })]),
  );
  pending.replacePermissions(location, [raw]);
  const failure = await assertRejects(
    () =>
      pending.permissions.replyPermission(
        { sessionID: "opcv2-ses_1", requestID: raw.id, optionId: "once" },
        undefined,
        true,
      ),
    OperationFailure,
  );
  assertEquals(failure.code, "permission.still-pending");
  assertEquals(reads, [{ location }]);
  assertEquals(pending.settled("permission", raw.id), false);
});

Deno.test("V2: a request that moves during an inventory of its old workspace stays moved", async () => {
  const pending = new V2Pending(() => undefined!, () => undefined, () => {});
  const from = { directory: "/repo", workspaceID: "ws1" };
  const to = { directory: "/repo", workspaceID: "ws2" };
  const permission = (resource: string) => ({
    id: "perm_1",
    sessionID: "ses_1",
    action: "read",
    resources: [resource],
  });
  const form = (
    title: string,
  ): Parameters<V2Pending["replaceForms"]>[1][0] => ({
    id: "frm_1",
    sessionID: "ses_1",
    title,
    fields: [{ key: "ok", type: "boolean" }],
  });
  pending.replace(from, [permission("old.ts")], [form("Old")]);
  const since = pending.arrivals;
  pending.acceptPermission(to, permission("new.ts"));
  pending.acceptForm(to, form("New"));
  pending.replacePermissions(from, [permission("old.ts")], undefined, since);
  pending.replaceForms(from, [form("Old")], undefined, since);
  assertEquals([...pending.routes()].map((row) => row.workspaceID), [
    "ws2",
    "ws2",
  ]);
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-ses_1"))[0].patterns,
    ["new.ts"],
  );
  assertEquals((await pending.forms.list())[0].title, "New");
});

Deno.test("V2: a control read keeps a permission that changed or arrived while it ran", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const permission = (id: string, resource: string) => ({
    id,
    sessionID: "ses_1",
    action: "read",
    resources: [resource],
  });
  const client = {
    read: (run: (api: unknown) => Promise<unknown>) =>
      run({
        permission: {
          request: {
            list: async () => {
              entered.resolve();
              await release.promise;
              return { data: [permission("perm_2", "old.ts")] };
            },
          },
        },
      }),
  } as unknown as V2Client;
  const pending = new V2Pending(() => client, () => undefined, () => {});
  pending.acceptPermission(
    { directory: "/repo" },
    permission("perm_1", "a.ts"),
  );
  const read = pending.permissions.currentPermissions!("opcv2-ses_1");
  await entered.promise;
  pending.acceptPermission(undefined, permission("perm_1", "changed.ts"));
  pending.acceptPermission(undefined, permission("perm_2", "new.ts"));
  release.resolve();
  await read;
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-ses_1")).map((row) => [
      row.id,
      row.patterns,
    ]),
    [["perm_1", ["changed.ts"]], ["perm_2", ["new.ts"]]],
  );
});

Deno.test("V2: a location dropped while a verified reply is sent leaves it unconfirmed", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const client = {
    effect: async () => {
      entered.resolve();
      await release.promise;
    },
    read: () => {
      reads++;
      return Promise.resolve({ data: [] });
    },
  } as unknown as V2Client;
  const pending = new V2Pending(() => client, () => undefined, () => {});
  const location = { directory: "/repo" };
  pending.retainLocations(new Set([locationKey(location)]));
  pending.acceptPermission(location, {
    id: "perm_1",
    sessionID: "ses_1",
    action: "read",
    resources: ["a.ts"],
  });
  const reply = pending.permissions.replyPermission(
    { sessionID: "opcv2-ses_1", requestID: "perm_1", optionId: "once" },
    undefined,
    true,
  );
  await entered.promise;
  pending.retainLocations(new Set());
  release.resolve();
  const failure = await assertRejects(() => reply, OperationFailure);
  assertEquals(failure.outcome, "unknown");
  assertEquals(failure.code, "permission.unconfirmed");
  assertEquals(reads, 0);
  assertEquals(pending.settled("permission", "perm_1"), false);
});

Deno.test("V2: a control read covers a directory that is loaded only in workspaces", async () => {
  const locations = ["ws1", "ws2"].map((workspaceID) => ({
    directory: "/repo",
    workspaceID,
  }));
  const reads: unknown[] = [];
  const client = {
    read: (run: (api: unknown) => Promise<unknown>) =>
      run({
        permission: {
          request: {
            list: (input: { location: { workspaceID?: string } }) => {
              reads.push(input.location);
              return Promise.resolve({
                data: input.location.workspaceID === "ws2"
                  ? [{
                    id: "perm_1",
                    sessionID: "ses_1",
                    action: "read",
                    resources: ["a.ts"],
                  }]
                  : [],
              });
            },
          },
        },
      }),
  } as unknown as V2Client;
  const pending = new V2Pending(
    () => client,
    (id) => ({ id, directory: "/repo" }) as never,
    () => {},
  );
  pending.retainLocations(
    new Set([...locations, { directory: "/other" }].map(locationKey)),
  );
  const rows = await pending.permissions.currentPermissions!("opcv2-ses_1");
  assertEquals(reads, locations);
  assertEquals(rows.map(({ id }) => id), ["perm_1"]);
});
