// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  FETCH_SLOTS,
  type FetchAdmission,
  fetchBodyKind,
  fetchCanPersist,
  fetchSelection,
  type FetchSession,
  type FetchTier,
  fetchTier,
  fetchTierCanAdmit,
  type FetchTierContext,
  latestFetchSessions,
} from "../fetch-tier.ts";

const active = { id: "project", inactive: false };
const inactive = { id: "inactive", inactive: true };
const session: FetchSession = { id: "one", project: active, timeUpdated: 7 };
const empty: FetchTierContext = { cached: new Set() };
const cached: FetchTierContext = { cached: new Set([session.id]) };

Deno.test("D147 tier and body kind use session facts, not row arrival or Inbox totals", () => {
  const witness = { disconnectWatermark: 10 };
  type Row = [
    string,
    Partial<FetchSession>,
    FetchTierContext,
    FetchTier | undefined,
    "delta" | "full" | undefined,
  ];
  const rows: Row[] = [
    [
      "selected above attention",
      { pending: [{ kind: "form" }] },
      {
        ...cached,
        selected: fetchSelection("one", "other"),
      },
      1,
      "delta",
    ],
    [
      "state fallback",
      {},
      { ...empty, selected: fetchSelection(undefined, "one") },
      1,
      "full",
    ],
    [
      "no selection",
      {},
      { ...empty, selected: fetchSelection(undefined, undefined) },
      undefined,
      undefined,
    ],
    [
      "cached even in inactive project",
      { project: inactive },
      cached,
      2,
      "delta",
    ],
    [
      "running anywhere",
      { running: true, project: inactive },
      empty,
      2,
      "full",
    ],
    ...(["permission", "question", "form"] as const).map((kind): Row => [
      `human ${kind} outranks cached and running`,
      { pending: [{ kind }], running: true },
      cached,
      "1a",
      "delta",
    ]),
    [
      "auto-approved ask",
      { pending: [{ kind: "permission", autoApproved: true }] },
      empty,
      undefined,
      undefined,
    ],
    [
      "first use has no finish attention",
      { finishWitnessedAt: 11 },
      empty,
      undefined,
      undefined,
    ],
    [
      "historical unseen in inactive project",
      { project: inactive, finishWitnessedAt: 9 },
      { ...empty, ...witness },
      undefined,
      undefined,
    ],
    [
      "just finished since disconnect",
      { finishWitnessedAt: 11 },
      { ...empty, ...witness },
      "1a",
      "full",
    ],
    [
      "must be strictly after disconnect",
      { finishWitnessedAt: 10 },
      { ...empty, ...witness },
      undefined,
      undefined,
    ],
    [
      "must also be after last view",
      { finishWitnessedAt: 11, lastViewedAt: 11 },
      { ...empty, ...witness },
      undefined,
      undefined,
    ],
    [
      "recent finish after last view",
      { finishWitnessedAt: 12, lastViewedAt: 11 },
      { ...empty, ...witness },
      "1a",
      "full",
    ],
    [
      "latest in active project",
      {},
      { ...empty, latest: new Set(["one"]) },
      3,
      "full",
    ],
    [
      "no eager read for inactive project",
      { project: inactive },
      { ...empty, latest: new Set(["one"]) },
      undefined,
      undefined,
    ],
    ...(["gone", "access", "provider", "invalid"] as const).map((
      definitive,
    ): Row => [
      `${definitive} is terminal even for the selection`,
      { definitive },
      { ...cached, selected: "one" },
      undefined,
      undefined,
    ]),
  ];
  for (const [name, facts, ctx, tier, body] of rows) {
    const target = { ...session, ...facts };
    assertEquals(fetchTier(target, ctx), tier, name);
    assertEquals(fetchBodyKind(target, ctx), body, name);
  }
});

Deno.test("D147 ranks five per active project by native updated time after higher tiers", () => {
  const projects = [active, { ...active, id: "other" }];
  const rows = projects.flatMap((project) =>
    Array.from({ length: 7 }, (_, index) => ({
      id: `${project.id}-${index}`,
      timeUpdated: index,
      project,
    }))
  );
  const targets = latestFetchSessions([
    ...rows,
    { id: "running", timeUpdated: 99, project: active, running: true },
    { id: "old-unseen", timeUpdated: 99, project: inactive },
    { id: "no-time", project: active },
  ], { selected: "project-6", cached: new Set(["other-6"]) });
  assertEquals(
    [...targets],
    projects.flatMap(({ id }) =>
      [5, 4, 3, 2, 1].map((rank) => `${id}-${rank}`)
    ),
  );
});

Deno.test("D147 reserves slots and waits for server admission, history, and tier-2 drain", () => {
  assertEquals(FETCH_SLOTS, { 1: 1, "1a": 1, 2: 2, 3: 1 });
  const state: FetchAdmission = {
    selected: "one",
    selectedAdmitted: false,
    historyComplete: true,
    tier2Queued: 0,
    inFlight: { 1: 0, "1a": 0, 2: 0, 3: 0 },
    latestAdmitted: 0,
  };
  assertEquals(fetchTierCanAdmit(1, state), true);
  assertEquals(fetchTierCanAdmit("1a", state), true);
  assertEquals(fetchTierCanAdmit(2, state), false);
  assertEquals(fetchTierCanAdmit(2, { ...state, selected: undefined }), true);
  const admitted = { ...state, selectedAdmitted: true };
  assertEquals(fetchTierCanAdmit(2, admitted), true);
  assertEquals(
    fetchTierCanAdmit(3, { ...admitted, historyComplete: false }),
    false,
  );
  assertEquals(fetchTierCanAdmit(3, { ...admitted, tier2Queued: 1 }), false);
  assertEquals(
    fetchTierCanAdmit(3, {
      ...admitted,
      inFlight: { ...state.inFlight, 2: 1 },
    }),
    false,
  );
  assertEquals(fetchTierCanAdmit(3, { ...admitted, latestAdmitted: 49 }), true);
  assertEquals(
    fetchTierCanAdmit(3, { ...admitted, latestAdmitted: 50 }),
    false,
  );
  const full = { ...admitted, inFlight: FETCH_SLOTS };
  for (const tier of [1, "1a", 2, 3] as const) {
    assertEquals(fetchTierCanAdmit(tier, full), false);
  }
  assertEquals(
    fetchTierCanAdmit(3, {
      ...admitted,
      inFlight: { ...state.inFlight, "1a": 1 },
    }),
    true,
  );
});

Deno.test("D147 tier 3 stays memory-only, and other tiers persist only viewed bodies", () => {
  for (const tier of [1, "1a", 2, 3] as const) {
    assertEquals(fetchCanPersist(tier, false), false);
    assertEquals(fetchCanPersist(tier, true), tier !== 3);
  }
});
