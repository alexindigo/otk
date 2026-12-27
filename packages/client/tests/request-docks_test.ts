// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import type {
  EntityState,
  PermissionRequest,
  QuestionRequest,
  SessionEvidence,
} from "@otk/protocol";
import {
  type EntityStateStore,
  nextPermissionDock,
  nextQuestionSurface,
  type PermissionDockState,
  type RequestDockFacts,
  requestDockFacts,
  type RequestLifetime,
} from "@otk/client";

const sessionID = "root";
const permission = (id: string, time = 1, owner = sessionID) =>
  ({
    id,
    sessionID: owner,
    time,
    kind: "bash",
    title: "bash",
    patterns: [],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: id },
  }) satisfies PermissionRequest;
const question = (id: string): QuestionRequest => ({
  id,
  sessionID,
  questions: [],
});

/** One server's facts, changed by the test between decisions. */
function facts<T extends { id: string }>(pending: T[] = []) {
  const state = {
    pending,
    connected: true,
    linked: true,
    stale: false,
    /** Permission evidence by session. */
    offered: {} as Record<string, string[]>,
    slotHeld: false,
    drafts: new Set<string>(),
    rows: {} as Record<string, Partial<RequestLifetime>>,
  };
  const entities = {
    get isStale() {
      return state.stale;
    },
    get(key: string) {
      const id = key.replace("session:", "");
      return {
        kind: "session",
        id,
        evidence: {
          requests: {
            permissions: (state.offered[id] ?? []).map((id) => ({ id })),
            questions: [],
          },
          ...(state.slotHeld ? { permissionSlotHeld: true } : {}),
        } as unknown as SessionEvidence,
      } as EntityState;
    },
  } as unknown as EntityStateStore;
  const read = (): RequestDockFacts<T> => ({
    sessionID,
    pending: state.pending,
    connected: state.connected,
    linked: () => state.linked,
    entry: (id) => id === "helper" ? { parentID: sessionID } : {},
    entities: () => entities,
    attention: {
      get: (_kind, id) => state.rows[id] as RequestLifetime | undefined,
      draft: (_kind, id) => state.drafts.has(id) ? "draft" : undefined,
    },
  });
  return { state, read };
}

/** A dock that shows `shown`, and the server's facts behind it. */
function shownDock(shown = permission("a")) {
  const server = facts([shown]);
  server.state.offered[shown.sessionID] = [shown.id];
  const dock = nextPermissionDock(undefined, server.read());
  assertEquals(dock, { request: shown });
  const next = (previous: PermissionDockState = dock) =>
    nextPermissionDock(previous, server.read());
  return { ...server, shown, dock, next };
}

Deno.test("the dock shows the oldest offered permission of the session's family", () => {
  const { state, read } = facts([
    permission("own", 3),
    permission("helper", 2, "helper"),
    permission("unoffered", 1),
  ]);
  state.offered = { [sessionID]: ["own"], helper: ["helper"] };
  assertEquals(nextPermissionDock(undefined, read()).request?.id, "helper");
  state.linked = false;
  assertEquals(nextPermissionDock(undefined, read()), {});
});

Deno.test("an unchanged dock returns its previous object", () => {
  const { state, dock, next, shown } = shownDock();
  assertStrictEquals(next(), dock);
  // A newer request waits behind the shown one.
  state.pending = [shown, permission("b", 2)];
  state.offered[sessionID] = ["a", "b"];
  assertStrictEquals(next(), dock);
  // A republished body is another request object, so the dock follows it.
  const republished = { ...shown };
  state.pending = [republished];
  const changed = next();
  assertNotStrictEquals(changed, dock);
  assertStrictEquals(changed.request, republished);
});

Deno.test("a settled permission is held until its evidence is gone", () => {
  const { state, dock, next, shown } = shownDock();
  state.pending = [];
  const held = next();
  assertEquals(held, { held: shown });
  assertStrictEquals(held.held, dock.request);
  assertStrictEquals(next(held), held);
  // The server can reserve the slot after it retires the request.
  state.offered = {};
  state.slotHeld = true;
  assertStrictEquals(next(held), held);
  state.slotHeld = false;
  const empty = next(held);
  assertEquals(empty, {});
  assertStrictEquals(next(empty), empty);
  assertStrictEquals(nextPermissionDock(undefined, facts([]).read()), empty);
});

Deno.test("the next permission replaces a held one", () => {
  const { state, next } = shownDock();
  const later = permission("b", 2);
  state.pending = [];
  const held = next();
  state.pending = [later];
  state.offered[sessionID] = ["a", "b"];
  assertEquals(next(held), { request: later });
});

Deno.test("a dismissed permission is not held", () => {
  const { state, next, shown } = shownDock();
  state.pending = [];
  const held = next();
  state.rows[shown.id] = { dismissed: true };
  assertEquals(next(), {});
  assertEquals(next(held), {});
});

Deno.test("an unlinked server clears a held permission", () => {
  const { state, next } = shownDock();
  state.pending = [];
  const held = next();
  state.linked = false;
  assertEquals(next(), {});
  assertEquals(next(held), {});
});

Deno.test("a lost connection clears the dock unless the reply has a draft", () => {
  const { state, dock, next, shown } = shownDock();
  state.connected = state.linked = false;
  state.stale = true;
  assertEquals(next(), {});
  state.drafts.add(shown.id);
  assertStrictEquals(next(), dock);
});

Deno.test("a harness reconnecting keeps a shown permission and admits no new one", () => {
  const { state, read, dock, next } = shownDock();
  state.linked = false;
  assertStrictEquals(next(), dock);
  assertEquals(nextPermissionDock(undefined, read()), {});
});

Deno.test("stale evidence holds a shown permission until it is fresh again", () => {
  const { state, next, shown } = shownDock();
  state.stale = true;
  const held = next();
  assertEquals(held, { held: shown });
  state.stale = false;
  assertEquals(next(held), { request: shown });
});

Deno.test("questions return a new array of the same request objects", () => {
  const a = question("a"), b = question("b");
  const { read } = facts([a, b]);
  const first = nextQuestionSurface(undefined, read());
  assertEquals(first.map(({ id }) => id), ["a", "b"]);
  const second = nextQuestionSurface(first, read());
  assertNotStrictEquals(second, first);
  assertStrictEquals(second[0], a);
  assertStrictEquals(second[1], b);
});

Deno.test("an interruption retains only the question on screen", () => {
  const a = question("a"), b = question("b");
  const { state, read } = facts([a, b]);
  const shown = nextQuestionSurface(undefined, read());
  state.linked = false;
  assertEquals(nextQuestionSurface(undefined, read()), []);
  const retained = nextQuestionSurface(shown, read());
  assertEquals(retained, [a]);
  assertStrictEquals(retained[0], a);
  state.pending = [b];
  assertEquals(nextQuestionSurface(shown, read()), [], "a was answered");
});

Deno.test("a stale form keeps a shown question and admits no new one", () => {
  const a = question("a"), b = question("b");
  const { state, read } = facts([a, b]);
  const shown = nextQuestionSurface(undefined, read());
  const stale = { form: { fresh: false } } as Partial<RequestLifetime>;
  state.rows = { b: stale };
  assertEquals(nextQuestionSurface(shown, read()), [a]);
  state.rows = { a: stale };
  assertEquals(nextQuestionSurface(shown, read()), [a]);
  assertEquals(nextQuestionSurface(undefined, read()), [b]);
});

Deno.test("a lost connection clears questions unless the answer has a draft", () => {
  const a = question("a");
  const { state, read } = facts([a, question("b")]);
  const shown = nextQuestionSurface(undefined, read());
  state.connected = false;
  assertEquals(nextQuestionSurface(shown, read()), []);
  state.drafts.add("a");
  assertEquals(nextQuestionSurface(shown, read()), [a]);
});

Deno.test("the facts read the target's server only when a decision asks", () => {
  const { read } = facts();
  const { attention, entities } = read();
  const reads: string[] = [];
  const at = (name: string, ...ids: (string | undefined)[]) =>
    reads.push([name, ...ids].join(" "));
  const pending = [permission("a")];
  const dock = requestDockFacts(
    {
      connected: (id) => !!at("connected", id),
      linked: (id, session) => !!at("linked", id, session),
      entry: (id, session) => void at("entry", id, session),
      inbox: (id) => {
        at("inbox", id);
        return { entities: entities() } as never;
      },
    },
    { sidecarId: "remote", sessionID },
    attention,
    pending,
  );
  assertEquals(reads, ["connected remote"]);
  assertEquals([dock.connected, dock.sessionID], [true, sessionID]);
  assertStrictEquals(dock.pending, pending);
  assertStrictEquals(dock.attention, attention);
  dock.linked("helper");
  dock.entry("helper");
  assertStrictEquals(dock.entities(), entities());
  assertEquals(reads.slice(1), [
    "linked remote helper",
    "entry remote helper",
    "inbox remote",
  ]);
});
