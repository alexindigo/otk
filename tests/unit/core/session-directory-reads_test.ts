// SPDX-License-Identifier: LGPL-3.0-only
// Plan decision 3: every session read goes through the Session Directory.
import { assertEquals, assertRejects } from "@std/assert";
import {
  type HarnessCore,
  markSessionNotFound,
  type SessionIdentity,
} from "@otk/harness";
import { heldTranscriptsMigrations, OtkDb, SessionDirectory } from "@otk/store";
import { SessionReads } from "../../../core/index/session-reads.ts";
import type { SessionAdmission } from "../../../core/index/ownership.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";

Deno.test("provisional absence writes nothing and settled absence waits for a directory acknowledgement", async function joinDirectoryVerdict() {
  const f = setup([]);
  const begun = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    let pending = true;
    let writes = 0;
    const reads = new SessionReads(
      () => ({
        core: f.core,
        admission: f.scope,
        get historyPending() {
          return pending;
        },
      }),
      undefined,
      undefined,
      f.directory,
      {
        async missing(key) {
          writes++;
          begun.resolve();
          await release.promise;
          f.directory.missing(key);
          return f.directory.verdict(key);
        },
        async found(key) {
          await Promise.resolve();
          f.directory.found(key);
          return f.directory.verdict(key);
        },
      },
    );
    await assertRejects(() => reads.getSession("absent"));
    assertEquals(writes, 0);
    pending = false;
    const read = assertRejects(
      () => reads.getSession("absent"),
      ExecutionFailure,
    );
    await begun.promise;
    const key = { instanceID: f.scope.instanceID, sessionID: "absent" };
    assertEquals(f.directory.verdict(key).state, "live");
    release.resolve();
    await read;
    assertEquals(f.directory.verdict(key).state, "missing");
    assertEquals(writes, 1);
  } finally {
    release.resolve();
    f.close();
  }
});

function admission(): SessionAdmission & { owned: Set<string> } {
  const owned = new Set<string>();
  return {
    owned,
    instanceID: "native",
    generation: 1,
    active: () => true,
    owns: (id) => owned.has(id),
    allows: () => true,
    claim: (id) => {
      owned.add(id);
      return true;
    },
  };
}

/** A native core that knows `alive` sessions and counts every read. */
function native(alive: Set<string>) {
  const calls: string[] = [];
  const row = (id: string): SessionIdentity => ({ id, directory: "/p" });
  const gone = (id: string) =>
    markSessionNotFound(new Error(`native: session ${id} not found`));
  const core = {
    identities: (ids: string[]) => {
      calls.push(`identities:${[...ids].sort().join(",")}`);
      return Promise.resolve(ids.filter((id) => alive.has(id)).map(row));
    },
    getSession: (id: string) => {
      calls.push(`get:${id}`);
      return alive.has(id)
        ? Promise.resolve(row(id))
        : Promise.reject(gone(id));
    },
    listMessages: (id: string) => {
      calls.push(`messages:${id}`);
      return alive.has(id)
        ? Promise.resolve({ sessionID: id, session: row(id), items: [] })
        : Promise.reject(gone(id));
    },
  } as unknown as HarnessCore;
  return { core, calls };
}

function setup(alive: string[]) {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  const directory = new SessionDirectory(db);
  const scope = admission();
  const live = new Set(alive);
  const { core, calls } = native(live);
  const reads = new SessionReads(
    () => ({ core, admission: scope }),
    undefined,
    undefined,
    directory,
  );
  return {
    reads,
    directory,
    scope,
    live,
    calls,
    core,
    close() {
      db.close();
      Deno.removeSync(path, { recursive: true });
    },
  };
}

const refused = (run: () => Promise<unknown>) =>
  assertRejects(run, ExecutionFailure).then((error) =>
    assertEquals(error.failure.code, "session.missing")
  );

Deno.test("unowned sessions are proven by one batched probe before any read", async () => {
  const t = setup(["ses_live"]);
  try {
    const results = await Promise.allSettled([
      t.reads.getSession("ses_live"),
      t.reads.getSession("ses_stale_1"),
      t.reads.getSession("ses_stale_2"),
    ]);
    assertEquals(results.map(({ status }) => status), [
      "fulfilled",
      "rejected",
      "rejected",
    ]);
    assertEquals(t.calls, [
      "identities:ses_live,ses_stale_1,ses_stale_2",
      "get:ses_live",
    ]);
    // The stale sessions are closed: no later read reaches native.
    await refused(() => t.reads.getSession("ses_stale_1"));
    await refused(() => t.reads.listMessages("ses_stale_2", {}));
    assertEquals(t.calls.length, 2);
  } finally {
    t.close();
  }
});

Deno.test("native's missing verdict on an owned session closes it for every later read", async () => {
  const t = setup([]);
  try {
    t.scope.owned.add("ses_gone");
    await refused(() => t.reads.listMessages("ses_gone", {}));
    await refused(() => t.reads.getSession("ses_gone"));
    assertEquals(await t.reads.identities(["ses_gone"]), []);
    assertEquals(t.calls, ["messages:ses_gone"]);
    assertEquals(
      t.directory.verdict({ instanceID: "native", sessionID: "ses_gone" })
        .state,
      "missing",
    );
  } finally {
    t.close();
  }
});

Deno.test("an ordinary read failure does not close the session", async () => {
  const t = setup(["ses_a"]);
  try {
    t.scope.owned.add("ses_a");
    (t.core as { getSession: unknown }).getSession = () =>
      Promise.reject(new Error("transport down"));
    await assertRejects(() => t.reads.getSession("ses_a"), Error, "transport");
    assertEquals(
      t.directory.verdict({ instanceID: "native", sessionID: "ses_a" }).state,
      "live",
    );
  } finally {
    t.close();
  }
});

Deno.test("positive native evidence reopens a missing session", async () => {
  const t = setup([]);
  const key = { instanceID: "native", sessionID: "ses_back" };
  try {
    t.directory.missing(key);
    t.live.add("ses_back");
    // An index row or a list row is the evidence; the Directory takes it.
    t.directory.found(key);
    assertEquals((await t.reads.getSession("ses_back")).id, "ses_back");
  } finally {
    t.close();
  }
});

Deno.test("identities answers closed sessions without native and records omissions", async () => {
  const t = setup(["ses_live"]);
  try {
    t.directory.accept(
      { instanceID: "native", sessionID: "ses_deleted" },
      true,
    );
    const rows = await t.reads.identities([
      "ses_live",
      "ses_deleted",
      "ses_unknown",
    ]);
    assertEquals(rows.map(({ id }) => id), ["ses_live"]);
    assertEquals(t.calls, ["identities:ses_live,ses_unknown"]);
    assertEquals(
      t.directory.verdict({ instanceID: "native", sessionID: "ses_unknown" })
        .state,
      "missing",
    );
  } finally {
    t.close();
  }
});

Deno.test("reads bound to a routed target use the same guard", async () => {
  const t = setup([]);
  try {
    const target = { harness: { core: t.core }, sessionAdmission: t.scope };
    t.scope.owned.add("ses_gone");
    await refused(() => t.reads.for(target).getSession("ses_gone"));
    await refused(() => t.reads.for(target).getSession("ses_gone"));
    assertEquals(await t.reads.for(target).identities(["ses_gone"]), []);
    assertEquals(t.calls, ["get:ses_gone"]);
  } finally {
    t.close();
  }
});

Deno.test("a refusal carries its verdict's revision and stored dismissal", async () => {
  const t = setup([]);
  const key = { instanceID: "native", sessionID: "ses_gone" };
  try {
    t.scope.owned.add("ses_gone");
    const first = await assertRejects(
      () => t.reads.getSession("ses_gone"),
      ExecutionFailure,
    );
    assertEquals(first.failure.facts?.revision, "1");
    assertEquals(first.failure.facts?.acknowledged, undefined);
    t.directory.acknowledge(key, 1);
    const later = await assertRejects(
      () => t.reads.getSession("ses_gone"),
      ExecutionFailure,
    );
    assertEquals(later.failure.facts?.acknowledged, true);
  } finally {
    t.close();
  }
});
