// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  compareFrames,
  crop,
  type Frame,
  parseIntent,
  type Regions,
  regionVerdict,
  validateRegions,
} from "../browser/visual/regions.ts";

const regions = {
  toolbar: [[0, 0, 1, 1], [1, 1, 1, 1]],
  sidebar: [[0, 1, 1, 1]],
} as const satisfies Regions;
const frame = (changed: number[] = []): Frame => {
  const data = new Uint8Array(16);
  for (const pixel of changed) data[pixel * 4 + 3] = 1;
  return { width: 2, height: 2, data };
};

Deno.test("declared exact change passes and yields a full diff and region crop", () => {
  const result = compareFrames(frame(), frame([0, 3]), regions);
  assertEquals(Object.entries(result.changed), [["toolbar", {
    count: 2,
    bounds: [0, 0, 2, 2],
  }]]);
  assertEquals(
    regionVerdict(result.changed, new Set(["toolbar"]), {
      edited: true,
      matchesCapture: true,
    }),
    [],
  );
  assert(result.diff);
  assertEquals(
    crop({ ...frame(), data: result.diff }, [1, 1, 1, 1]).data,
    Uint8Array.of(255, 0, 105, 255),
  );
  assertEquals(compareFrames(frame(), frame(), regions).diff, undefined);
});

Deno.test("one pixel outside a declaration fails even with an exact replacement", () => {
  const { changed } = compareFrames(frame(), frame([0, 1, 2]), regions);
  assertEquals(
    regionVerdict(changed, new Set(["toolbar"]), {
      edited: true,
      matchesCapture: true,
    }),
    [
      { id: "unassigned", reason: "undeclared" },
      { id: "sidebar", reason: "undeclared" },
    ],
  );
});

Deno.test("unused declarations and invalid baseline updates fail", () => {
  assertEquals(
    regionVerdict({}, new Set(["toolbar"]), {
      edited: false,
      matchesCapture: true,
    }),
    [
      { id: "toolbar", reason: "expected-but-unchanged" },
    ],
  );
  for (
    const [expected, edited, matchesCapture, reason] of [
      [[], true, true, "undeclared-baseline-edit"],
      [["toolbar"], false, false, "candidate-baseline-mismatch"],
    ] as const
  ) {
    assert(
      regionVerdict({}, new Set(expected), { edited, matchesCapture }).some((
        e,
      ) => e.reason === reason),
    );
  }
});

Deno.test("invalid geometry and frame lengths cannot compare green", () => {
  assertThrows(() => compareFrames(frame(), { ...frame(), width: 1 }, regions));
  assertThrows(() =>
    compareFrames(frame(), { ...frame(), data: new Uint8Array(0) }, regions)
  );
  assertThrows(() =>
    validateRegions(2, 2, { ...regions, overlay: [[0, 0, 1, 2]] })
  );
  assertThrows(() =>
    validateRegions(2, 2, { ...regions, overlay: [[2, 2, 1, 1]] })
  );
});

Deno.test("intent only permits unique exact, known frame/region pairs", () => {
  const entry = { scene: "example", width: 2, region: "toolbar" };
  const context = { "example@2": regions };
  const manifest = { schema: 1, reason: "Reason", changes: [entry] };
  assertEquals(
    parseIntent(manifest, context).get("example@2"),
    new Set(["toolbar"]),
  );
  for (
    const changes of [
      [],
      [entry, entry],
      ...["*", "unassigned", "unknown"].map((region) => [{ ...entry, region }]),
      [{ ...entry, width: 20 }],
    ]
  ) {
    assertThrows(() => parseIntent({ ...manifest, changes }, context));
  }
  assertThrows(() => parseIntent({ ...manifest, reason: " " }, context));
});
