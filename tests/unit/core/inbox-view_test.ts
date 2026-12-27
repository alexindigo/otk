// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { EntityState, IndexMetadata } from "@otk/protocol";
import {
  createInboxViewHydrator,
  hydrateInboxViewMetadata,
  selectedSessionEntity,
} from "../../../core/features/inbox-view.ts";

const metadata = (id: string, parentID?: string): IndexMetadata => ({
  id,
  parentID,
  projectID: "p",
  directory: "/p",
  title: id,
  timeCreated: 1,
  timeUpdated: 2,
  archived: false,
  status: "idle",
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
});

Deno.test("Inbox view metadata acquires only missing keys and demanded ancestry", async () => {
  const indexed = new Map([
    ["warm-row", metadata("warm-row", "warm-parent")],
    ["warm-parent", metadata("warm-parent", "cold-ancestor")],
    ["warm-label", metadata("warm-label", "not-leased")],
  ]);
  const signal = new AbortController().signal;
  const calls: string[][] = [];
  const selections: (string | undefined)[] = [];
  const index = { getMetadata: (id: string) => indexed.get(id) };
  const hydrate = (
    ids: readonly string[],
    received?: AbortSignal,
    selected?: string,
  ) => {
    assertStrictEquals(received, signal);
    calls.push([...ids]);
    selections.push(selected);
    return Promise.resolve();
  };
  await hydrateInboxViewMetadata({
    epoch: 1,
    selected: "cold-selected",
    crumbs: ["cold-crumb"],
    rows: ["warm-row", "cold-row"],
  }, {
    index,
    hydrate,
    keys: ["extra-key", "cold-row"],
    labels: ["warm-label", "cold-label", "cold-label", "cold-row"],
  }, signal);
  assertEquals(calls, [[
    "extra-key",
    "cold-row",
    "cold-crumb",
    "cold-selected",
    "cold-ancestor",
    "cold-label",
  ]]);
  assertEquals(selections, ["cold-selected"]);

  for (const id of calls[0]) indexed.set(id, metadata(id));
  await hydrateInboxViewMetadata(
    {
      epoch: 2,
      selected: "cold-selected",
      crumbs: ["cold-crumb"],
      rows: ["warm-row", "cold-row"],
    },
    { index, hydrate, labels: ["warm-label", "cold-label"] },
    signal,
  );
  assertEquals(calls.length, 1);
});

Deno.test("createInboxViewHydrator cancels superseded epochs and close, swallows aborts, and reports non-abort errors safely", async () => {
  const started: { epoch: number; signal: AbortSignal }[] = [];
  const gates = new Map<number, PromiseWithResolvers<void>>();
  const errors: unknown[] = [];
  const hydrator = createInboxViewHydrator(
    (scope, signal) => {
      started.push({ epoch: scope.epoch, signal });
      const gate = Promise.withResolvers<void>();
      gates.set(scope.epoch, gate);
      return gate.promise;
    },
    (error) => errors.push(error),
  );

  const outer = new AbortController();
  const p1 = hydrator.schedule(
    { epoch: 1, directory: "/a", crumbs: [], rows: [] },
    outer.signal,
  );
  assertEquals(started.length, 1);
  assertEquals(started[0].signal.aborted, false);

  // Scheduling epoch 2 immediately aborts epoch 1's hydration signal.
  const p2 = hydrator.schedule(
    { epoch: 2, directory: "/b", crumbs: [], rows: [] },
    outer.signal,
  );
  assertEquals(started[0].signal.aborted, true);
  assertEquals(started.length, 2);
  assertEquals(started[1].signal.aborted, false);

  // Rejecting an aborted epoch is swallowed (never reported to onError).
  gates.get(1)!.reject(new DOMException("aborted", "AbortError"));
  await p1;
  assertEquals(errors, []);

  // Rejecting an active epoch with a real error reports it safely via onError.
  const boom = new Error("digest unavailable");
  gates.get(2)!.reject(boom);
  await p2;
  assertEquals(errors, [boom]);

  // abort() cancels the active epoch cleanly.
  const p3 = hydrator.schedule(
    { epoch: 3, directory: "/c", crumbs: [], rows: [] },
    outer.signal,
  );
  assertEquals(started[2].signal.aborted, false);
  hydrator.abort();
  assertEquals(started[2].signal.aborted, true);
  gates.get(3)!.reject(new Error("late failure after abort"));
  await p3;
  assertEquals(errors, [boom]);
});

Deno.test("selectedSessionEntity attaches composerLink and owning taskKey when assigned", () => {
  const base: EntityState = {
    kind: "session",
    id: "ses-1",
    state: "none",
    previous: "none",
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
  };
  const assigned = selectedSessionEntity({
    composerLink: () => "running",
    taskOf: () => "task/main-task",
  }, base);
  assertEquals(assigned.composerLink, "running");
  assertEquals(assigned.taskKey, "task:task/main-task");

  const unassigned = selectedSessionEntity({
    composerLink: () => "none",
    taskOf: () => undefined,
  }, base);
  assertEquals(unassigned.composerLink, "none");
  assertEquals("taskKey" in unassigned, false);
});
