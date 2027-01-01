// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { type TurnPathCollapseState, turnPathRevealOwner } from "@otk/client";
import {
  isCommittedTrailingRow,
  remapRetiredAnchor,
  retainMountedRows,
} from "../components/virtual-list-lifetime.ts";

const box = (top: number, bottom: number, left = 0, right = 100) => ({
  top,
  bottom,
  left,
  right,
});

Deno.test(
  "only live mounted rows omitted by measured demand can be retained",
  () => {
    const reads: string[] = [];
    const retained = retainMountedRows(
      ["admitted", "gone", "detached", "grown"],
      ["admitted", "new"],
      new Set(["admitted", "detached", "grown", "new", "unseen"]),
      (key) => {
        reads.push(key);
        return key === "detached" ? undefined : box(90, 125);
      },
      () => box(0, 100),
    );
    assertEquals(retained, ["grown"]);
    assertEquals(reads, ["detached", "grown"]);
  },
);

Deno.test(
  "a zero footprint survives at a closed edge but not past the clip",
  () => {
    const rows = new Map([
      ["top", box(0, 0)],
      ["bottom", box(100, 100)],
      ["touching", box(100, 110)],
      ["clipped", box(10, 20, 100, 120)],
    ]);
    const live = new Set(rows.keys());
    const retained = (top: number, bottom: number) =>
      retainMountedRows(
        [...live],
        [],
        live,
        (key) => rows.get(key),
        () => box(top, bottom),
      );
    assertEquals(retained(0, 100), ["top", "bottom"]);
    assertEquals(retained(10, 90), []);
    assertEquals(retained(0, 0), []);
  },
);

Deno.test(
  "2.453b: remapRetiredAnchor remaps folded and leadingWork anchors through turnPathRevealOwner before neighbor fallback",
  () => {
    const fold = {
      key: "silent-turns:reply:w1",
      turns: [],
      actions: 2,
      errors: 0,
      badges: [],
      stops: [],
      rowKeys: ["reply:w1", "reply:w2"],
    };
    const collapse: TurnPathCollapseState = {
      keys: ["silent-turns:reply:w1", "reply:final"],
      folds: new Map([[fold.key, fold]]),
      members: new Map([
        ["reply:w1", {
          fold,
          turn: {
            key: "reply:w1",
            rowKeys: ["reply:w1"],
            startedAt: 1,
            actions: 1,
            errors: 0,
            badges: [],
          },
        }],
      ]),
      compactedIntervals: new Set(),
      settledReplies: new Set(["reply:final"]),
      leadingWork: new Map([
        ["reply:final", { rowKeys: ["reply:lead"], stops: [] }],
      ]),
      leadingOwners: new Map([["reply:lead", "reply:final"]]),
    };

    // Row folded into brand-new silent-turns fold (not yet connected) -> offset 0.
    assertEquals(
      remapRetiredAnchor({
        anchor: { key: "reply:w1", offset: 24 },
        included: new Set(["silent-turns:reply:w1", "reply:final"]),
        anchorable: () => true,
        remapAnchor: (key) => turnPathRevealOwner(collapse, key),
        connectedRowStart: () => undefined,
        viewportTop: () => 224,
        previous: ["reply:w1", "reply:final"],
        measuredNeighbor: () => true,
        rowStart: () => 500,
      }),
      { key: "silent-turns:reply:w1", offset: 0 },
    );

    // Row absorbed into leadingWork of connected reply below scrollTop -> clamped offset 0.
    assertEquals(
      remapRetiredAnchor({
        anchor: { key: "reply:lead", offset: 40 },
        included: new Set(["silent-turns:reply:w1", "reply:final"]),
        anchorable: () => true,
        remapAnchor: (key) => turnPathRevealOwner(collapse, key),
        connectedRowStart: (key) => key === "reply:final" ? 300 : undefined,
        viewportTop: () => 140,
        previous: ["reply:lead", "reply:final"],
        measuredNeighbor: () => true,
        rowStart: () => 300,
      }),
      { key: "reply:final", offset: 0 },
    );

    // Connected owner already at or above scrollTop preserves relative offset.
    assertEquals(
      remapRetiredAnchor({
        anchor: { key: "reply:lead", offset: 40 },
        included: new Set(["reply:final"]),
        anchorable: () => true,
        remapAnchor: (key) => turnPathRevealOwner(collapse, key),
        connectedRowStart: (key) => key === "reply:final" ? 120 : undefined,
        viewportTop: () => 145,
        previous: ["reply:lead", "reply:final"],
        measuredNeighbor: () => true,
        rowStart: () => 120,
      }),
      { key: "reply:final", offset: 25 },
    );

    // If owner is missing or non-anchorable, fall back to measured neighbor.
    assertEquals(
      remapRetiredAnchor({
        anchor: { key: "reply:gone", offset: 12 },
        included: new Set(["reply:next"]),
        anchorable: (key) => key !== "gap:1",
        remapAnchor: () => "gap:1",
        connectedRowStart: () => undefined,
        viewportTop: () => 412,
        previous: ["reply:gone", "reply:next"],
        measuredNeighbor: (key) => key === "reply:next",
        rowStart: (key) => key === "reply:next" ? 400 : undefined,
      }),
      { key: "reply:next", offset: 12 },
    );
  },
);

Deno.test(
  "2.453b: isCommittedTrailingRow admits measured trailing row while re-measuring and rejects provisional tails",
  () => {
    assertEquals(
      isCommittedTrailingRow({
        key: "reply:tail",
        currentLastKey: "reply:tail",
        connected: true,
        contained: true,
        measured: true,
      }),
      true,
    );
    assertEquals(
      isCommittedTrailingRow({
        key: "reply:new",
        currentLastKey: "reply:tail",
        connected: true,
        contained: true,
        measured: true,
      }),
      false,
    );
    assertEquals(
      isCommittedTrailingRow({
        key: "reply:tail",
        currentLastKey: "reply:tail",
        connected: true,
        contained: true,
        measured: false,
      }),
      false,
    );
    assertEquals(
      isCommittedTrailingRow({
        key: "reply:tail",
        currentLastKey: "reply:tail",
        connected: false,
        contained: true,
        measured: true,
      }),
      false,
    );
  },
);
