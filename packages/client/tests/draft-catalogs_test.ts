// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import type { HarnessInstance } from "@otk/protocol";
import { createDraftCatalogs, type DraftCatalogFacts } from "../mod.ts";

const project = { sidecarId: "local", directory: "/project" };

function instances(ids: string[], capabilities = ["catalogs"]) {
  return ids.map((id) => ({ id, capabilities }) as unknown as HarnessInstance);
}

function fixture() {
  const log: string[] = [];
  let opened = 0;
  let failure: Error | undefined;
  const owner = createDraftCatalogs({
    draftCatalogs(server, directory, ids, selected) {
      if (failure) throw failure;
      const name = ++opened;
      log.push(`open ${name} ${server}${directory} ${ids} on ${selected}`);
      return {
        leases: new Map(),
        selected: () => undefined,
        select: (id) => void log.push(`select ${name} ${id}`),
        dispose: () => void log.push(`release ${name}`),
      };
    },
  });
  const facts = (
    ids: string[],
    patch: Partial<DraftCatalogFacts> = {},
  ): DraftCatalogFacts => ({
    live: false,
    target: () => project,
    place: () => ({ connected: instances(ids), stoppedSlots: [] }),
    selected: () => ids[0],
    ...patch,
  });
  return {
    owner,
    facts,
    fail: (cause?: Error) => failure = cause,
    /** What happened since the last call. */
    events: () => log.splice(0),
  };
}

Deno.test("repeated updates of an unchanged place keep the one borrower", () => {
  const { owner, facts, events } = fixture();
  const first = owner.update(facts(["a", "b"]));
  assertEquals(events(), ["open 1 local/project a,b on a"]);
  for (let i = 0; i < 3; i++) {
    assertStrictEquals(owner.update(facts(["a", "b"])), first);
  }
  assertEquals(events(), ["select 1 a", "select 1 a", "select 1 a"]);
});

Deno.test("another selected instance reuses the borrower", () => {
  const { owner, facts, events } = fixture();
  const first = owner.update(facts(["a", "b"]));
  events();
  assertStrictEquals(
    owner.update(facts(["a", "b"], { selected: () => "b" })),
    first,
  );
  assertEquals(events(), ["select 1 b"]);
});

Deno.test("a changed project or instance set releases once, then opens", () => {
  const { owner, facts, events } = fixture();
  owner.update(facts(["a"]));
  events();
  owner.update(facts(["a", "b"]));
  assertEquals(events(), ["release 1", "open 2 local/project a,b on a"]);
  const moved = facts(["a", "b"], {
    target: () => ({ ...project, directory: "/other" }),
  });
  owner.update(moved);
  assertEquals(events(), ["release 2", "open 3 local/other a,b on a"]);
  owner.update({ ...moved, target: () => ({ ...project, sidecarId: "far" }) });
  assertEquals(events(), ["release 3", "open 4 far/project a,b on a"]);
});

Deno.test("instances without catalogs are not borrowed or asked for", () => {
  const { owner, facts, events } = fixture();
  owner.update(facts(["a"]));
  events();
  const without = facts([], {
    place: () => ({ connected: instances(["a"], []), stoppedSlots: [] }),
    selected: () => {
      throw new Error("nothing is borrowed, so nothing is selected");
    },
  });
  assertEquals(owner.update(without), undefined);
  assertEquals(owner.update(without), undefined);
  assertEquals(events(), ["release 1"]);
});

Deno.test("a live session releases the leases once and reads no draft facts", () => {
  const { owner, facts, events } = fixture();
  owner.update(facts(["a"]));
  events();
  const unread = () => {
    throw new Error("a live session has no draft place");
  };
  const live = { live: true, target: unread, place: unread, selected: unread };
  assertEquals(owner.update(live), undefined);
  assertEquals(owner.update(live), undefined);
  assertEquals(events(), ["release 1"]);
  owner.update(facts(["a"]));
  assertEquals(events(), ["open 2 local/project a on a"]);
});

Deno.test("a moment without a draft or place keeps the leases", () => {
  const { owner, facts, events } = fixture();
  const first = owner.update(facts(["a"]));
  events();
  assertEquals(
    owner.update(facts(["a"], { target: () => undefined })),
    undefined,
  );
  assertEquals(
    owner.update(facts(["a"], { place: () => undefined })),
    undefined,
  );
  assertEquals(events(), []);
  assertStrictEquals(owner.update(facts(["a"])), first);
});

Deno.test("a failed open leaves no borrower and is tried again", () => {
  const { owner, facts, fail, events } = fixture();
  owner.update(facts(["a"]));
  fail(new Error("stopped"));
  assertThrows(() => owner.update(facts(["b"])), Error, "stopped");
  fail();
  events();
  owner.update(facts(["a"]));
  assertEquals(events(), ["open 2 local/project a on a"]);
});

Deno.test("dispose releases once and is final", () => {
  const { owner, facts, events } = fixture();
  owner.update(facts(["a"]));
  events();
  owner.dispose();
  owner.dispose();
  assertEquals(events(), ["release 1"]);
  assertEquals(owner.update(facts(["a"])), undefined);
  assertEquals(events(), []);
});
