// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertExists, assertThrows } from "@std/assert";
import * as store from "../mod.ts";
import { clearUnpublishedDraftEdits } from "../features/saved-branches.ts";

for (const first of ["outbox", "browser"] as const) {
  Deno.test(`exact revert has one saved copy when ${first} publishes first`, async () => {
    const path = Deno.makeTempDirSync({ prefix: "exact-saved-branch-" });
    const db = new store.OtkDb(path, [store.savedBranchesMigrations], {
      busyms: 0,
    });
    try {
      const saved = new store.SavedBranches(db);
      const scope = { principal: "alice", profile: "profile" };
      const session = "opcv2-session", boundary = "m1";
      const witness = {
        boundary,
        stage: "stage-1",
        epoch: "epoch",
        ids: [boundary],
        revisions: { m1: 1 },
      };
      const begin = function (id: string, stage = witness.stage) {
        saved.begin(scope, {
          id,
          session,
          boundary,
          created: 10,
          pending: true,
          witness: JSON.stringify({ ...witness, stage }),
        });
      };
      const payload = new Uint8Array([5, 6]);
      begin("outbox");
      saved.append(scope, "outbox", 0, "session", 0, new Uint8Array([1]), true);
      begin("browser");
      saved.append(
        scope,
        "browser",
        0,
        "draft",
        0,
        payload.subarray(0, 1),
        false,
      );
      saved.append(scope, "browser", 0, "draft", 1, payload.subarray(1), true);
      if (first === "browser") {
        saved.append(
          scope,
          "browser",
          1,
          "session",
          0,
          new Uint8Array([1]),
          true,
        );
        assertEquals(saved.finishCapture(scope, "browser", 2, 1).id, first);
        assertEquals(saved.finishCapture(scope, "outbox", 1, 0).id, first);
      } else {
        assertEquals(saved.finishCapture(scope, "outbox", 1, 0).id, first);
        saved.settle(scope, "outbox", 20);
        assertEquals(saved.finishCapture(scope, "browser", 1, 1).id, first);
      }
      assertEquals(saved.list(scope, session, 10).map((row) => row.id), [
        first,
      ]);
      assertEquals(saved.exactCopy(scope, session, witness)?.id, first);
      assertEquals(
        saved.exactCopy({ ...scope, profile: "other" }, session, witness),
        undefined,
      );
      assertEquals(
        saved.exactCopy(scope, session, { ...witness, stage: "new" }),
        undefined,
      );
      const ordinal = first === "browser" ? 0 : 1;
      assertEquals(
        saved.chunk(scope, first, ordinal, 0)?.payload,
        payload.subarray(0, 1),
      );
      assertEquals(
        saved.chunk(scope, first, ordinal, 1)?.payload,
        payload.subarray(1),
      );
      assertEquals(saved.retire(scope, first, true), true);
      while (saved.reclaim(scope, first)) { /* bounded store reclamation */ }
      assertEquals(saved.retire(scope, first, true), false);
      assertEquals(saved.list(scope, session, 10), []);
      begin("late");
      saved.append(scope, "late", 0, "draft", 0, payload, true);
      assertThrows(
        () => saved.finishCapture(scope, "late", 1, 1),
        Error,
        "deleted",
      );
      assertEquals(saved.list(scope, session, 10), []);
      begin("restaged", "stage-2");
      saved.append(scope, "restaged", 0, "session", 0, payload, true);
      assertEquals(saved.finishCapture(scope, "restaged", 1, 0).id, "restaged");
    } finally {
      await db.close();
      Deno.removeSync(path, { recursive: true });
    }
  });
}

Deno.test("current otk.db upgrades without modifying pre-archive user state", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branches-" });
  const opts = { busyms: 0 };
  const old = [
    store.prefsMigrations,
    store.frecencyMigrations,
    store.projectsMigrations,
    store.programsMigrations,
    store.checkoutsMigrations,
    store.tasksMigrations,
    store.seenMigrations,
    store.finishesMigrations,
    store.projectTemplatesMigrations,
    store.permissionMigrations,
    store.sessionReferenceMigrations,
    store.requestsMigrations,
    store.pluginStorageMigrations,
  ];
  const prefsOptions = {
    defaults: { compact: false },
    validate: (key: unknown, value: unknown): key is "compact" =>
      key === "compact" && typeof value === "boolean",
    invalid: () => new Error("Invalid pref"),
  };
  const migration = Reflect.get(store, "savedBranchesMigrations") as
    | store.FeatureMigrations
    | undefined;
  try {
    const db = new store.OtkDb(path, old, opts);
    try {
      new store.Prefs(db, prefsOptions).set("compact", true);
      assertEquals(
        db.connection.prepare(
          "SELECT name FROM sqlite_schema WHERE name='saved_branches'",
        ).get(),
        undefined,
      );
    } finally {
      await db.close();
    }
    assertExists(migration, "Missing saved-branch feature migration");
    for (let open = 0; open < 2; open++) {
      const next = new store.OtkDb(path, [...old, migration], opts);
      try {
        assertEquals(new store.Prefs(next, prefsOptions).get().compact, true);
        assertEquals(
          next.connection.prepare("SELECT count(*) AS n FROM saved_branches")
            .get()?.n,
          0,
        );
        assertEquals(
          next.connection.prepare(
            "SELECT version FROM otk_migrations WHERE feature='saved-branches'",
          ).get()?.version,
          1,
        );
      } finally {
        await next.close();
      }
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("saved branches hide provisional bytes and retire exact scoped identities before reclamation", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-" });
  const scope = { principal: "alice", profile: "first" };
  const foreign = { ...scope, profile: "second" };
  const id = "one", session = "opcv2-session";
  let db = new store.OtkDb(path, [store.savedBranchesMigrations], {
    busyms: 0,
  });
  try {
    let saved = new store.SavedBranches(db);
    saved.begin(scope, {
      id,
      session,
      boundary: "msg-1",
      created: 10,
      pending: true,
      witness: "stage",
      legacy: { key: "key", digest: "digest" },
    });
    const data = new Uint8Array(65536);
    saved.append(scope, id, 0, "draft", 0, data, false);
    assertEquals(saved.chunk(scope, id, 0, 0), undefined);
    assertThrows(() => saved.finalize(scope, id, 0));
    assertThrows(() => saved.append(scope, id, 0, "draft", 65535, data, true));
    assertThrows(() =>
      saved.append(foreign, id, 0, "draft", 65536, data, true)
    );
    saved.append(scope, id, 0, "draft", 65536, data, true);
    let observed = 0;
    saved.listen((owner, branch) => {
      if (saved.get(owner, branch)) observed++;
    });
    assertThrows(() =>
      db.write((tx) => {
        saved.finalize(scope, id, 1, tx);
        throw new Error("rollback");
      })
    );
    assertEquals(observed, 0);
    saved.finalize(scope, id, 1);
    assertEquals(observed, 1);
    await db.close();
    db = new store.OtkDb(path, [store.savedBranchesMigrations], { busyms: 0 });
    saved = new store.SavedBranches(db);
    assertEquals(saved.list(scope, session, 5).map((row) => row.id), [id]);
    assertEquals(saved.list(foreign, session, 5), []);
    assertEquals(saved.chunk(scope, id, 0, 65536)?.payload, data);
    assertEquals(
      saved.chunk({ ...scope, principal: "bob" }, id, 0, 0),
      undefined,
    );
    assertEquals(saved.retire(scope, id, true), true);
    assertEquals(saved.chunk(scope, id, 0, 0), undefined);
    while (saved.reclaim(scope, id)) { /* bounded steps */ }
    assertEquals(saved.legacy(scope, "key", "digest"), {
      id,
      state: "retired",
    });
    assertThrows(() =>
      saved.begin(scope, {
        id,
        session,
        boundary: "msg-1",
        created: 10,
        pending: true,
        witness: "stage",
      })
    );
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("retired branch maintenance resumes after restart in scoped 32-row steps", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-reclaim-" });
  const open = () =>
    new store.OtkDb(path, [store.savedBranchesMigrations], { busyms: 0 });
  const retired = [
    { principal: "alice", profile: "retired" },
    { principal: "bob", profile: "retired" },
  ];
  const staging = { principal: "alice", profile: "staging" };
  const published = { principal: "bob", profile: "published" };
  const id = "same-id";
  let db = open();
  function snapshot(scope: store.BranchScope) {
    const bind = [scope.principal, scope.profile, id];
    return {
      manifest: db.connection.prepare(
        "SELECT * FROM saved_branches WHERE principal=? AND profile=? AND id=?",
      ).get(...bind),
      chunks: db.connection.prepare(
        "SELECT * FROM saved_branch_chunks WHERE principal=? AND profile=? AND id=? ORDER BY ordinal,offset",
      ).all(...bind),
      records: db.connection.prepare(
        "SELECT * FROM saved_branch_records WHERE principal=? AND profile=? AND id=? ORDER BY ordinal",
      ).all(...bind),
    };
  }
  try {
    let saved = new store.SavedBranches(db);
    // An already-drained retired manifest must not hide later payloads.
    const empty = { principal: "0-empty", profile: "retired" };
    saved.begin(empty, {
      id,
      session: "session",
      boundary: "boundary",
      created: 1,
      pending: true,
      witness: "empty-witness",
    });
    saved.retire(empty, id, false);
    assertEquals(saved.reclaimOneRetired(), false);
    for (const scope of [...retired, staging, published]) {
      saved.begin(scope, {
        id,
        session: "session",
        boundary: "boundary",
        created: 10,
        pending: true,
        witness: JSON.stringify({ boundary: "boundary", stage: "stage" }),
      });
      for (let ordinal = 0; ordinal < 70; ordinal++) {
        saved.append(
          scope,
          id,
          ordinal,
          "message",
          0,
          new Uint8Array([ordinal]),
          false,
        );
        saved.append(
          scope,
          id,
          ordinal,
          "message",
          1,
          new Uint8Array([ordinal + 1]),
          true,
        );
      }
      if (scope !== staging) saved.finalize(scope, id, 70);
      if (retired.includes(scope)) saved.retire(scope, id, true);
    }
    // Simulate cancellation after the request managed only one bounded step.
    assertEquals(saved.reclaim(retired[0], id), true);
    const retained = [empty, ...retired, staging, published].map(snapshot);
    await db.close();
    db = open();
    saved = new store.SavedBranches(db);
    let steps = 0;
    for (;;) {
      const before = retired.map(snapshot);
      const reclaimed = saved.reclaimOneRetired();
      const after = retired.map(snapshot);
      let changed = 0;
      for (let i = 0; i < retired.length; i++) {
        const chunks = before[i].chunks.length - after[i].chunks.length;
        const records = before[i].records.length - after[i].records.length;
        if (!chunks && !records) continue;
        changed++;
        if (before[i].chunks.length) {
          assertEquals(chunks, Math.min(32, before[i].chunks.length));
          assertEquals(records, 0);
        } else {
          assertEquals(chunks, 0);
          assertEquals(records, Math.min(32, before[i].records.length));
        }
        assert(chunks + records > 0 && chunks + records <= 32);
      }
      assertEquals(changed, reclaimed ? 1 : 0);
      for (
        const [i, scope] of [empty, ...retired, staging, published].entries()
      ) {
        const current = snapshot(scope);
        assertEquals(current.manifest, retained[i].manifest);
        if (scope === staging || scope === published || scope === empty) {
          assertEquals(current, retained[i]);
        }
      }
      if (!reclaimed) {
        assertEquals(
          after.map(({ chunks, records }) => [
            chunks.length,
            records.length,
          ]),
          [[0, 0], [0, 0]],
        );
        break;
      }
      steps++;
    }
    assertEquals(steps, 15);
    assertEquals(saved.reclaimOneRetired(), false);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("saved branch storage reopens 50 MiB of distinct bounded chunks", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-large-" });
  const open = () =>
    new store.OtkDb(path, [store.savedBranchesMigrations], { busyms: 0 });
  const scope = { principal: "owner", profile: "profile" };
  const id = "large";
  const count = 800;
  const size = 65536;
  let db = open();
  try {
    let saved = new store.SavedBranches(db);
    saved.begin(scope, {
      id,
      session: "opcv2-session",
      boundary: "boundary",
      created: 10,
      pending: true,
      witness: "stage",
    });
    for (let i = 0; i < count; i++) {
      const body = new Uint8Array(size).fill(i & 255);
      new DataView(body.buffer).setUint32(0, i);
      saved.append(scope, id, 0, "message", i * size, body, i === count - 1);
    }
    assertEquals(saved.finalize(scope, id, 1).bytes, 50 * 1024 * 1024);
    await db.close();
    db = open();
    saved = new store.SavedBranches(db);
    for (const i of [0, 7, 256, count - 1]) {
      const chunk = saved.chunk(scope, id, 0, i * size)!;
      assertEquals(
        new DataView(chunk.payload.buffer, chunk.payload.byteOffset).getUint32(
          0,
        ),
        i,
      );
      assertEquals(chunk.payload.at(-1), i & 255);
      assertEquals(chunk.last, i === count - 1);
    }
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("clearUnpublishedDraftEdits removes only incomplete published draft edits and chunks", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-clear-" });
  const db = new store.OtkDb(path, [store.savedBranchesMigrations], {
    busyms: 0,
  });
  const scope = { principal: "alice", profile: "profile" };
  try {
    const saved = new store.SavedBranches(db);
    // Published branch with 1 published record and 2 staged chunks of an abandoned draft edit.
    saved.begin(scope, {
      id: "published",
      session: "branch-session",
      boundary: "m1",
      created: 10,
      pending: false,
      witness: "w1",
    });
    saved.append(
      scope,
      "published",
      0,
      "session",
      0,
      new Uint8Array([1, 2, 3]),
      true,
    );
    saved.finalize(scope, "published", 1);
    saved.append(
      scope,
      "published",
      1,
      "draft",
      0,
      new Uint8Array([10, 11]),
      false,
      undefined,
      "edit-abandoned",
    );
    saved.append(
      scope,
      "published",
      1,
      "draft",
      2,
      new Uint8Array([12, 13]),
      false,
      undefined,
      "edit-abandoned",
    );

    // Provisional branch with an incomplete draft must remain untouched.
    saved.begin(scope, {
      id: "provisional",
      session: "branch-session",
      boundary: "m2",
      created: 11,
      pending: true,
      witness: "w2",
    });
    saved.append(
      scope,
      "provisional",
      0,
      "draft",
      0,
      new Uint8Array([20, 21]),
      false,
    );

    // Retired branch must remain untouched.
    saved.begin(scope, {
      id: "retired",
      session: "branch-session",
      boundary: "m3",
      created: 12,
      pending: false,
      witness: "w3",
    });
    saved.append(
      scope,
      "retired",
      0,
      "session",
      0,
      new Uint8Array([30]),
      true,
    );
    saved.finalize(scope, "retired", 1);
    saved.append(
      scope,
      "retired",
      1,
      "draft",
      0,
      new Uint8Array([31]),
      false,
      undefined,
      "edit-retired",
    );
    saved.retire(scope, "retired", true);

    assertEquals(clearUnpublishedDraftEdits(db, scope, "missing"), {
      records: 0,
      chunks: 0,
    });
    assertEquals(clearUnpublishedDraftEdits(db, scope, "provisional"), {
      records: 0,
      chunks: 0,
    });
    assertEquals(clearUnpublishedDraftEdits(db, scope, "retired"), {
      records: 0,
      chunks: 0,
    });
    assertEquals(clearUnpublishedDraftEdits(db, scope, "published"), {
      records: 1,
      chunks: 2,
    });
    // Second call is an idempotent no-op.
    assertEquals(clearUnpublishedDraftEdits(db, scope, "published"), {
      records: 0,
      chunks: 0,
    });

    // Published record and manifest counts are intact.
    const summary = saved.get(scope, "published")!;
    assertEquals(summary.records, 1);
    assertEquals(summary.bytes, 3);
    assertEquals(
      saved.chunk(scope, "published", 0, 0)?.payload,
      new Uint8Array([1, 2, 3]),
    );
    assertEquals(
      db.connection.prepare(
        "SELECT count(*) AS n FROM saved_branch_records WHERE principal=? AND profile=? AND id=?",
      ).get(scope.principal, scope.profile, "provisional")?.n,
      1,
    );
    assertEquals(
      db.connection.prepare(
        "SELECT count(*) AS n FROM saved_branch_records WHERE principal=? AND profile=? AND id=?",
      ).get(scope.principal, scope.profile, "retired")?.n,
      2,
    );
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("interrupted multi-chunk draft append does not reserve next ordinal and rejects mid-stream foreign edits", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-draft-edit-" });
  const open = () =>
    new store.OtkDb(path, [store.savedBranchesMigrations], { busyms: 0 });
  const scope = { principal: "alice", profile: "profile" };
  const id = "published-branch";
  let db = open();
  try {
    let saved = new store.SavedBranches(db);
    saved.begin(scope, {
      id,
      session: "branch-session",
      boundary: "m1",
      created: 10,
      pending: false,
      witness: "stage",
    });
    saved.append(scope, id, 0, "session", 0, new Uint8Array([1, 2]), true);
    saved.finalize(scope, id, 1);

    // Abandoned multi-chunk draft edit: commits 2 non-final chunks then stops.
    saved.append(
      scope,
      id,
      1,
      "draft",
      0,
      new Uint8Array([10, 11]),
      false,
      undefined,
      "edit-abandoned",
    );
    saved.append(
      scope,
      id,
      1,
      "draft",
      2,
      new Uint8Array([12, 13]),
      false,
      undefined,
      "edit-abandoned",
    );
    assertEquals(saved.get(scope, id)?.records, 1);
    assertEquals(saved.get(scope, id)?.bytes, 2);
    assertEquals(saved.chunk(scope, id, 1, 0), undefined);

    // Mid-stream foreign edit (offset > 0) must be rejected without disturbing active staging.
    assertThrows(
      () =>
        saved.append(
          scope,
          id,
          1,
          "draft",
          4,
          new Uint8Array([99]),
          true,
          undefined,
          "edit-foreign",
        ),
      Error,
      "Saved branch chunk out of order",
    );
    // Wrong offset from same edit must still be rejected.
    assertThrows(
      () =>
        saved.append(
          scope,
          id,
          1,
          "draft",
          3,
          new Uint8Array([99]),
          true,
          undefined,
          "edit-abandoned",
        ),
      Error,
      "Saved branch chunk out of order",
    );

    // Failed offset=0 replacement (empty payload violates CHECK constraint) must roll back atomically.
    assertThrows(() =>
      saved.append(
        scope,
        id,
        1,
        "draft",
        0,
        new Uint8Array(0),
        true,
        undefined,
        "edit-invalid",
      )
    );
    assertEquals(
      db.connection.prepare(
        "SELECT edit, bytes FROM saved_branch_records WHERE principal=? AND profile=? AND id=? AND ordinal=1",
      ).get(scope.principal, scope.profile, id),
      { edit: "edit-abandoned", bytes: 4 },
    );

    // Simulate process restart / DB reopen after crash.
    await db.close();
    db = open();
    saved = new store.SavedBranches(db);

    // Fresh multi-chunk edit at offset=0 reclaims the abandoned staging atomically.
    const partA = new Uint8Array([21, 22, 23]);
    const partB = new Uint8Array([24, 25]);
    saved.append(scope, id, 1, "draft", 0, partA, false, undefined, "edit-new");
    // Late mid-stream chunk from the replaced edit must be rejected while edit-new is staged.
    assertThrows(
      () =>
        saved.append(
          scope,
          id,
          1,
          "draft",
          3,
          new Uint8Array([99]),
          true,
          undefined,
          "edit-abandoned",
        ),
      Error,
      "Saved branch chunk out of order",
    );
    // Idempotent restart of the same edit ID from offset=0 succeeds cleanly.
    saved.append(scope, id, 1, "draft", 0, partA, false, undefined, "edit-new");
    saved.append(scope, id, 1, "draft", 3, partB, true, undefined, "edit-new");

    assertEquals(saved.get(scope, id)?.records, 2);
    assertEquals(saved.get(scope, id)?.bytes, 2 + 5);
    assertEquals(saved.chunk(scope, id, 1, 0), {
      type: "draft",
      payload: partA,
      last: false,
    });
    assertEquals(saved.chunk(scope, id, 1, 3), {
      type: "draft",
      payload: partB,
      last: true,
    });
    // Late chunk after publication is rejected as out-of-order ordinal.
    assertThrows(
      () =>
        saved.append(
          scope,
          id,
          1,
          "draft",
          4,
          new Uint8Array([99]),
          true,
          undefined,
          "edit-abandoned",
        ),
      Error,
      "Saved branch record out of order",
    );

    // Single-chunk fresh edit at offset=0 also reclaims an abandoned multi-chunk draft.
    saved.append(
      scope,
      id,
      2,
      "draft",
      0,
      new Uint8Array([40, 41]),
      false,
      undefined,
      "edit-abandoned-2",
    );
    const single = new Uint8Array([50, 51, 52, 53]);
    saved.append(
      scope,
      id,
      2,
      "draft",
      0,
      single,
      true,
      undefined,
      "edit-single",
    );
    assertEquals(saved.get(scope, id)?.records, 3);
    assertEquals(saved.get(scope, id)?.bytes, 2 + 5 + 4);
    assertEquals(saved.chunk(scope, id, 2, 0), {
      type: "draft",
      payload: single,
      last: true,
    });
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("finishCapture adopts browser drafts over abandoned partial draft staging on winner", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-adopt-" });
  const db = new store.OtkDb(path, [store.savedBranchesMigrations], {
    busyms: 0,
  });
  const scope = { principal: "alice", profile: "profile" };
  const session = "branch-session", boundary = "m1";
  const witness = JSON.stringify({
    boundary,
    stage: "stage-1",
    epoch: "epoch",
    ids: [boundary],
    revisions: { m1: 1 },
  });
  try {
    const saved = new store.SavedBranches(db);
    saved.begin(scope, {
      id: "winner",
      session,
      boundary,
      created: 10,
      pending: true,
      witness,
    });
    saved.append(
      scope,
      "winner",
      0,
      "session",
      0,
      new Uint8Array([1, 2]),
      true,
    );
    saved.finishCapture(scope, "winner", 1, 0);

    // Leave an abandoned multi-chunk draft edit at ordinal = winner.records (1).
    saved.append(
      scope,
      "winner",
      1,
      "draft",
      0,
      new Uint8Array([9, 9]),
      false,
      undefined,
      "edit-abandoned",
    );
    saved.append(
      scope,
      "winner",
      1,
      "draft",
      2,
      new Uint8Array([9, 9]),
      false,
      undefined,
      "edit-abandoned",
    );

    // Losing capture has 2 complete browser drafts to adopt onto winner.
    saved.begin(scope, {
      id: "browser",
      session,
      boundary,
      created: 11,
      pending: true,
      witness,
    });
    const draft1 = new Uint8Array([10, 11, 12]);
    const draft2 = new Uint8Array([20, 21]);
    saved.append(
      scope,
      "browser",
      0,
      "draft",
      0,
      draft1.subarray(0, 2),
      false,
    );
    saved.append(scope, "browser", 0, "draft", 2, draft1.subarray(2), true);
    saved.append(scope, "browser", 1, "draft", 0, draft2, true);

    const adopted = saved.finishCapture(scope, "browser", 2, 2);
    assertEquals(adopted.id, "winner");
    assertEquals(adopted.records, 3);
    assertEquals(adopted.bytes, 2 + draft1.length + draft2.length);
    assertEquals(saved.chunk(scope, "winner", 1, 0), {
      type: "draft",
      payload: draft1.subarray(0, 2),
      last: false,
    });
    assertEquals(saved.chunk(scope, "winner", 1, 2), {
      type: "draft",
      payload: draft1.subarray(2),
      last: true,
    });
    assertEquals(saved.chunk(scope, "winner", 2, 0), {
      type: "draft",
      payload: draft2,
      last: true,
    });

    // Late mid-stream chunk from the abandoned edit is cleanly rejected.
    assertThrows(
      () =>
        saved.append(
          scope,
          "winner",
          1,
          "draft",
          4,
          new Uint8Array([99]),
          true,
          undefined,
          "edit-abandoned",
        ),
      Error,
      "Saved branch record out of order",
    );
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});
