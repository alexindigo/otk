// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { heldTranscriptsMigrations, OtkDb, SessionDirectory } from "../mod.ts";

async function directory<T>(
  run: (directory: SessionDirectory) => T,
): Promise<T> {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    return run(new SessionDirectory(db));
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
}
const key = { instanceID: "native", sessionID: "ses_a" };

Deno.test("a session never seen is live at generation 0", () =>
  directory((d) => {
    assertEquals(d.verdict(key), { state: "live", generation: 0 });
    assertEquals(d.missingKeys(), []);
  }));

Deno.test("native's missing verdict ends the lifetime once and is kept", () =>
  directory((d) => {
    assertEquals(d.missing(key), true);
    assertEquals(d.missing(key), false);
    assertEquals(d.verdict(key), { state: "missing", generation: 1 });
    assertEquals(d.generation(key), undefined);
    assertEquals(d.isMissing("ses_a"), true);
    assertEquals(d.isMissing("ses_b"), false);
    assertEquals(d.missingKeys(), [key]);
  }));

Deno.test("positive native evidence reopens a missing session with a new generation", () =>
  directory((d) => {
    d.missing(key);
    assertEquals(d.found(key), true);
    assertEquals(d.found(key), false);
    assertEquals(d.verdict(key), { state: "live", generation: 2 });
    assertEquals(d.current(key, 0), false);
    assertEquals(d.missingKeys(), []);
  }));

Deno.test("a deletion outranks a missing verdict; only the index reopens it", () =>
  directory((d) => {
    d.accept(key, true);
    assertEquals(d.missing(key), false);
    assertEquals(d.found(key), false);
    assertEquals(d.verdict(key).state, "deleted");
    d.accept(key, false);
    assertEquals(d.verdict(key), { state: "live", generation: 2 });
  }));

Deno.test("an index resurrection also ends a missing verdict", () =>
  directory((d) => {
    d.missing(key);
    d.accept(key, false);
    assertEquals(d.verdict(key), { state: "live", generation: 2 });
  }));

Deno.test("the missing cache survives a new owner of the same database", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    new SessionDirectory(db).missing(key);
    const reopened = new SessionDirectory(db);
    assertEquals(reopened.verdict(key).state, "missing");
    assertEquals(reopened.found(key), true);
    assertEquals(new SessionDirectory(db).verdict(key).state, "live");
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("a notice dismissal is stored on the exact missing verdict", () =>
  directory((d) => {
    assertEquals(d.acknowledge(key, 0), false, "nothing missing to dismiss");
    d.missing(key);
    assertEquals(d.acknowledge(key, 0), false, "an older verdict");
    assertEquals(d.acknowledge(key, 1), true);
    assertEquals(d.verdict(key), {
      state: "missing",
      generation: 1,
      acknowledged: true,
    });
    // The session returns and goes missing again: a new verdict alerts.
    d.found(key);
    d.missing(key);
    assertEquals(d.verdict(key), { state: "missing", generation: 3 });
  }));
