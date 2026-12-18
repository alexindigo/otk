// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { IndexMetadata } from "@otk/protocol";
import { hydrateInboxViewMetadata } from "../../../core/features/inbox-view.ts";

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
