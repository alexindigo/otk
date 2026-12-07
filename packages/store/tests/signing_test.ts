// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  OtkDb,
  programsMigrations,
  ProgramStore,
  signingMigrations,
  SigningStore,
} from "@otk/store";

Deno.test("signing migration upgrades, retains installation identity and commits sparse choices", async () => {
  const dir = await Deno.makeTempDir({ prefix: "signing-db-" });
  function open(signing: boolean) {
    return new OtkDb(dir, [
      programsMigrations,
      ...(signing ? [signingMigrations] : []),
    ], { busyms: 5000 });
  }
  try {
    let db = open(false);
    const named = new ProgramStore(db).create("u", "existing");
    db.close();
    db = open(true);
    const signing = new SigningStore(db);
    const id = signing.installation();
    const programs = new ProgramStore(db, signing);
    const source = {
      id: "env",
      kind: "agent-socket",
      path: "/guest/agent.sock",
      label: "Agent",
    } as const;
    const key = {
      fingerprint: "fingerprint",
      label: "Test",
      publicKey: new Uint8Array([1, 2]),
      sourceID: source.id,
    };
    const reference = { holderID: id, fingerprint: key.fingerprint };
    const program = { kind: "program", id: named } as const;
    const automatic = programs.ensureAuto("u", "owner");
    const auto = { kind: "program", id: automatic } as const;
    const project = { kind: "project", id: "p" } as const;
    assertEquals(programs.hasActive("u", named), true);
    const publications: (typeof reference | undefined)[] = [];
    signing.listen(() => publications.push(signing.policy(program)));
    assertThrows(() =>
      db.write((tx) => {
        signing.setPolicy(program, reference, tx);
        throw new Error("abort");
      })
    );
    assertEquals(publications, []);
    db.write((tx) => {
      signing.putSource(source, tx);
      signing.setVolunteer(key, true, tx);
      signing.setPolicy(program, reference, tx);
      signing.setPolicy(auto, reference, tx);
      signing.setPolicy(project, reference, tx);
    });
    assertEquals(publications, [reference]);
    assertEquals(signing.sources(), [source]);
    assertEquals(signing.key(key.fingerprint), { ...key, volunteered: true });
    assertEquals(signing.keys(), [{ ...key, volunteered: true }]);
    programs.rename("u", named, "renamed");
    assertEquals(signing.policy(program), reference);
    programs.remove("u", named);
    programs.dismiss("u", automatic);
    signing.setVolunteer(key, false);
    assertEquals(signing.key(key.fingerprint), { ...key, volunteered: false });
    assertEquals(signing.policy(project), reference);
    assertEquals(signing.policy(program), undefined);
    assertEquals(signing.policy(auto), undefined);
    db.close();
    db = open(true);
    try {
      const reopened = new SigningStore(db);
      assertEquals(reopened.installation(), id);
      assertEquals(reopened.policy(project), reference);
      reopened.setPolicy(project, undefined);
      assertEquals(reopened.policy(project), undefined);
    } finally {
      db.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("peer migration retains installation, enrollment and last seen across reopen", async function () {
  const dir = await Deno.makeTempDir({ prefix: "peers-db-" });
  const address = "peer.example:4096";
  let db = new OtkDb(dir, [{
    ...signingMigrations,
    migrations: signingMigrations.migrations.slice(0, 1),
  }], { busyms: 5000 });
  try {
    const id = new SigningStore(db).installation();
    db.close();
    db = new OtkDb(dir, [signingMigrations], { busyms: 5000 });
    const store = new SigningStore(db, () => 50);
    assertEquals(store.installation(), id);
    assertEquals(store.acceptsPeers(), false);
    store.setAcceptsPeers(true);
    store.addPeer(address);
    store.addPeer(address);
    assertEquals(store.peers(), [{
      id: address,
      address,
      label: address,
      lastSeen: null,
    }]);
    assertEquals(store.seePeer("holder", "Holder", address), true);
    assertEquals(store.seePeer("wrong", "Wrong", address), false);
    assertEquals(store.seePeer("incoming", "Incoming", undefined), true);
    assertEquals(store.seePeer("holder", "Holder again", undefined), true);
    db.close();
    db = new OtkDb(dir, [signingMigrations], { busyms: 5000 });
    const reopened = new SigningStore(db);
    assertEquals(reopened.acceptsPeers(), true);
    assertEquals(reopened.peers(), [
      { id: "holder", address, label: "Holder again", lastSeen: 50 },
      { id: "incoming", address: null, label: "Incoming", lastSeen: 50 },
    ]);
    reopened.removePeer("holder");
    assertEquals(reopened.peers().map(({ id }) => id), ["incoming"]);
    assertEquals(reopened.seePeer("holder", "Removed", address), false);
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
