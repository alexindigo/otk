// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { PendingObservation } from "../pending-facts.ts";
import type { V2Client } from "../client.ts";
import { pendingReport, sameDirectorySet, V2Pending } from "../pending.ts";
import { opencodeV2SessionID as ids } from "../ids.ts";
import { observeRequestProjection } from "../../../tests/support/request-observation.ts";

Deno.test("sameDirectorySet compares membership rather than order or identity", () => {
  assertEquals(sameDirectorySet(undefined, new Set()), false);
  assertEquals(sameDirectorySet(new Set(), new Set()), true);
  assertEquals(
    sameDirectorySet(new Set(["a", "b"]), new Set(["b", "a"])),
    true,
  );
  assertEquals(sameDirectorySet(new Set(["a"]), new Set(["b"])), false);
  assertEquals(sameDirectorySet(new Set(["a"]), new Set()), false);
});

for (const mode of ["reply", "current"] as const) {
  Deno.test(`unchanged locations do not invalidate an overlapping ${mode} inventory`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const client = {
      effect: () => Promise.resolve(),
      read: async () => {
        entered.resolve();
        await release.promise;
        return { data: [] };
      },
    } as unknown as V2Client;
    const owner = new V2Pending(
      () => client,
      () => ({ directory: "/repo" }),
      () => {},
    );
    owner.retainLocations(new Set(["/repo"]));
    owner.acceptPermission({ directory: "/repo" }, {
      id: "req",
      sessionID: "ses_one",
      action: "read",
      resources: [],
    });
    const result = mode === "reply"
      ? owner.permissions.replyPermission(
        {
          sessionID: "opcv2-ses_one",
          requestID: "req",
          optionId: "once",
        },
        undefined,
        true,
      )
      : owner.permissions.currentPermissions!("opcv2-ses_one");
    await entered.promise;
    owner.retainLocations(new Set(["/repo"]));
    release.resolve();
    await result;
    assertEquals(owner.settled("permission", "req"), true);
  });
}

Deno.test("contract current reads native inventory even without a retained permission", async () => {
  const reads: unknown[] = [];
  const client = {
    read: (run: (api: unknown) => Promise<unknown>) =>
      run({
        permission: {
          request: {
            list: (input: unknown) => {
              reads.push(input);
              return Promise.resolve({
                data: [{
                  id: "live",
                  sessionID: "ses_one",
                  action: "read",
                  resources: [],
                }, {
                  id: "foreign",
                  sessionID: "ses_other",
                  action: "read",
                  resources: [],
                }],
              });
            },
          },
        },
      }),
  } as unknown as V2Client;
  const owner = new V2Pending(
    () => client,
    () => ({ directory: "/repo" }),
    () => {},
  );
  const { items } = await owner.contract.permissions.current({
    id: "opcv2-ses_one" as SessionID,
  }, { signal: new AbortController().signal });
  assertEquals(reads, [{ location: { directory: "/repo" } }]);
  assertEquals(items.map((row) => [row.id, row.ownerSessionID]), [
    ["live", "opcv2-ses_one"],
  ]);
});

for (const mode of ["unlocated", "unloaded", "disconnected"] as const) {
  Deno.test(`current permission inventory fails closed when ${mode}`, async () => {
    let reads = 0;
    const client = {
      read: () => {
        reads++;
        return Promise.resolve({ data: [] });
      },
    } as unknown as V2Client;
    const owner = new V2Pending(
      () => client,
      () => mode === "unlocated" ? undefined : { directory: "/repo" },
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => mode !== "disconnected",
    );
    if (mode === "unloaded") {
      owner.acceptPermission({ directory: "/repo" }, {
        id: "req",
        sessionID: "ses_one",
        action: "read",
        resources: [],
      });
      owner.retainLocations(new Set());
    }
    const error = await assertRejects(
      () => owner.permissions.currentPermissions!("opcv2-ses_one"),
      OperationFailure,
    );
    assertEquals([error.outcome, error.code, reads], [
      "unavailable",
      "native.unavailable",
      0,
    ]);
    assertEquals(owner.settled("permission", "req"), false);
  });
}

for (const outcome of ["pending", "unknown", "event"] as const) {
  Deno.test(`V2 automatic permission verification: ${outcome}`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const location = { directory: "/repo", workspaceID: "workspace" };
    const raw = {
      id: "request",
      sessionID: "ses_one",
      action: "read",
      resources: ["README.md"],
      source: { id: "call", messageID: "msg" },
    };
    const reads: unknown[] = [];
    const client = {
      async effect() {
        entered.resolve();
        await release.promise;
      },
      read: (run: (api: unknown) => Promise<unknown>) =>
        run({
          permission: {
            request: {
              list: (input: unknown) => {
                reads.push(input);
                return outcome === "unknown"
                  ? Promise.reject(new Error("Inventory unavailable"))
                  : Promise.resolve({ data: [raw] });
              },
            },
          },
        }),
    } as unknown as V2Client;
    const owner = new V2Pending(() => client, () => undefined, () => {});
    owner.acceptPermission(location, raw);
    const reply = owner.permissions.replyPermission(
      {
        sessionID: "opcv2-ses_one",
        requestID: raw.id,
        optionId: "once",
      },
      undefined,
      true,
    );
    await entered.promise;
    assertEquals(reads, []);
    if (outcome === "event") owner.settle("permission", raw.id, raw.sessionID);
    release.resolve();
    if (outcome === "event") {
      await reply;
      assertEquals(reads, []);
      assertEquals(owner.settled("permission", raw.id), true);
    } else {
      const failure = await assertRejects(() => reply, OperationFailure);
      assertEquals(
        failure.outcome,
        outcome === "pending" ? "rejected" : "unknown",
      );
      if (outcome === "pending") {
        assertEquals(failure.code, "permission.still-pending");
      }
      assertEquals(reads, [{ location }]);
      assertEquals(owner.settled("permission", raw.id), false);
    }
  });
}

for (const kind of ["permission", "form", "question"] as const) {
  Deno.test(`a retired ${kind} route does not confirm settlement while a reply is in flight`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let dispatches = 0;
    const client = {
      effect: async () => {
        dispatches++;
        entered.resolve();
        await release.promise;
      },
    } as unknown as V2Client;
    const owner = new V2Pending(() => client, () => undefined, () => {});
    const location = { directory: "/repo" };
    const permission = {
      id: "req",
      sessionID: "ses_one",
      action: "read",
      resources: ["README.md"],
    };
    const form = {
      id: "req",
      sessionID: "ses_one",
      metadata: { kind: "question" },
      fields: [{ key: "q0", type: "string" }],
    };
    const accept = () =>
      kind === "permission"
        ? owner.acceptPermission(location, permission)
        : owner.acceptForm(location, form);
    const reply = () =>
      kind === "permission"
        ? owner.permissions.replyPermission({
          sessionID: "opcv2-ses_one",
          requestID: "req",
          optionId: "once",
        })
        : kind === "form"
        ? owner.forms.reply("req", { q0: "yes" })
        : owner.questions.answerQuestion("req", [["yes"]]);
    assertEquals(accept(), true);
    const inFlight = reply();
    try {
      await entered.promise;
      owner.retainLocations(new Set());
      const error = await assertRejects(reply, OperationFailure);
      assertEquals(error.outcome, "unavailable");
      assertEquals(accept(), true, "Native can rediscover the same request");
    } finally {
      release.resolve();
      await inFlight;
    }
    assertEquals(
      owner.settled(kind === "permission" ? kind : "form", "req"),
      true,
    );
    assertEquals(
      accept(),
      false,
      "Stale replay cannot undo confirmed settlement",
    );
    await reply();
    assertEquals(dispatches, 1);
  });
}

Deno.test("a permission retirement cannot expire behind newer request settlements", async () => {
  const owner = new V2Pending(() => undefined!, () => undefined, () => {});
  owner.settle("permission", "per_old", "ses_one");
  for (let n = 0; n < 4097; n++) {
    owner.settle("permission", `per_${n}`, "ses_one");
  }
  owner.acceptPermission({ directory: "/repo" }, {
    id: "per_old",
    sessionID: "ses_one",
    action: "read",
    resources: ["README.md"],
  });
  assertEquals(owner.settled("permission", "per_old"), true);
  assertEquals(await owner.permissions.listPermissions("opcv2-ses_one"), []);
});

Deno.test("request projection replacement cannot orphan a question", () => {
  const location = { directory: "/repo" };
  const observation = observeRequestProjection(
    ids.encode("child") as SessionID,
    location.directory,
  );
  const owner = new V2Pending(() => undefined!, () => undefined, (id, op) => {
    const report = pendingReport(observation.stream, id, op);
    if (report) observation.accept(report);
  });
  try {
    owner.acceptForm(location, {
      id: "q",
      sessionID: "child",
      metadata: { kind: "question" },
      fields: [{ key: "q0", type: "string" }],
    });
    assertEquals(observation.content.questions.length, 1);
    owner.acceptForm(location, {
      id: "q",
      sessionID: "child",
      fields: [{ key: "ok", type: "boolean" }],
    });
    assertEquals(observation.content.questions, []);
    owner.settle("form", "q", "child");
    assertEquals(observation.content.forms, []);
  } finally {
    observation.close();
  }
});

for (const local of [false, true]) {
  Deno.test(`V2 settled permissions cannot return through stale inventories or events: local=${local}`, async () => {
    const events: PendingObservation[] = [];
    const client = {
      effect: (run: (api: unknown) => Promise<void>) =>
        run({
          permission: { reply: () => Promise.resolve() },
        }),
    } as unknown as V2Client;
    const owner = new V2Pending(
      () => client,
      () => undefined,
      (_id, op) => events.push(op),
    );
    const location = { directory: "/repo" };
    const request = {
      id: "permission",
      sessionID: "ses_one",
      action: "read",
      resources: ["README.md"],
    };
    owner.acceptPermission(location, request);
    if (local) {
      await owner.permissions.replyPermission({
        sessionID: "opcv2-ses_one",
        requestID: request.id,
        optionId: "once",
      });
    } else owner.settle("permission", request.id, request.sessionID);
    const settled = events.length;
    owner.replacePermissions(
      location,
      [request] as Parameters<V2Pending["replacePermissions"]>[1],
    );
    owner.acceptPermission(location, request);
    assertEquals(await owner.permissions.listPermissions("opcv2-ses_one"), []);
    assertEquals(
      events.length,
      settled,
      "No stale request may republish content after settlement",
    );
  });
  for (const sessionID of ["ses_one", "global"]) {
    Deno.test(`V2 settled forms cannot return through stale inventories or events: local=${local}, owner=${sessionID}`, async () => {
      const events: PendingObservation[] = [];
      const client = {
        effect: (run: (api: unknown) => Promise<void>) =>
          run({
            session: { form: { reply: () => Promise.resolve() } },
          }),
      } as unknown as V2Client;
      const owner = new V2Pending(
        () => client,
        () => undefined,
        (_id, op) => events.push(op),
      );
      const location = { directory: "/repo" };
      const form: Parameters<V2Pending["replaceForms"]>[1][number] = {
        id: "form",
        sessionID,
        title: "Confirm",
        fields: [{ key: "ok", type: "boolean" }],
      };
      owner.acceptForm(location, form);
      if (local) await owner.forms.reply(form.id, { ok: true });
      else owner.settle("form", form.id, sessionID);
      const settled = events.length;
      owner.replaceForms(
        location,
        [form] as Parameters<V2Pending["replaceForms"]>[1],
      );
      owner.acceptForm(location, form);
      assertEquals(await owner.forms.list(), []);
      assertEquals(
        events.length,
        settled,
        "No stale form may republish content after settlement",
      );
    });
  }
}
