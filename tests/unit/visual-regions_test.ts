// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  compareFrames,
  crop,
  type Frame,
  parseIntent,
  type Regions,
  regionVerdict,
  type Registry,
  spillSignal,
  staleRegions,
  validateRegions,
  withRegisteredChrome,
} from "../browser/visual/regions.ts";

Deno.test("a frame borrows a chrome locator only when registered and missing", () => {
  const strip = { "task-strip": [[0, 0, 1, 1]] } as const;
  const locators = { sidebar: "sidebar locator" };
  const explicit = { ...locators, "task-strip": "explicit locator" };
  const unexpected = {
    "task-strip": () => {
      throw new Error("unneeded task-strip locator");
    },
  };
  assertEquals(withRegisteredChrome({}, locators, unexpected), locators);
  assertEquals(withRegisteredChrome(strip, explicit, unexpected), explicit);
  assertEquals(
    withRegisteredChrome(strip, locators, {
      "task-strip": () => "shared locator",
      "right-rail": () => "unregistered locator",
    }),
    {
      ...locators,
      "task-strip": "shared locator",
    },
  );
});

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

Deno.test("unused declarations warn; invalid baseline updates still fail", () => {
  assertEquals(
    regionVerdict({}, new Set(["toolbar"]), {
      edited: false,
      matchesCapture: true,
    }),
    [],
  );
  assertEquals(staleRegions({}, new Set(["toolbar"])), ["toolbar"]);
  assertEquals(
    staleRegions(
      { toolbar: { bounds: [0, 0, 1, 1], count: 1 } },
      new Set(["toolbar"]),
    ),
    [],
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

Deno.test("spill signal names the changed pixels, diff and intersecting capture elements", () => {
  assertEquals(
    spillSignal(
      { count: 2, bounds: [1, 2, 3, 4] },
      "visual/example@2-diff.png",
      {
        neighbor: [4, 2, 3, 1],
        button: [1, 1, 1, 2],
      },
    ),
    "undeclared: 2 changed pixels; bounds [1, 2, 3, 4]; diff visual/example@2-diff.png; capture elements button; restore the unrelated UI, or declare this area if the change is intentional",
  );
});

Deno.test("frame intent validates the same geometry used for pixel comparison", () => {
  const map = { "example@2": regions };
  const intent = {
    issue: "proof",
    frames: {
      "example@2": {
        toolbar: { expect: "Toolbar change", rects: regions.toolbar },
        sidebar: { expect: "Sidebar change" },
      },
    },
  };
  assertEquals(
    parseIntent(intent, map).get("example@2"),
    new Set(["toolbar", "sidebar"]),
  );
  const mismatched = {
    "example@2": { ...regions, toolbar: [[0, 0, 2, 1]] },
  } as const;
  assertThrows(
    () => parseIntent(intent, mismatched),
    Error,
    "example@2/toolbar",
  );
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

Deno.test("canonical collapsed right-rail changes are attributed without admitting neighboring pixels", async () => {
  const registry = JSON.parse(
    await Deno.readTextFile(
      new URL("../browser/visual/scenes.json", import.meta.url),
    ),
  ) as { height: number; frames: Registry };
  const collapsedScenes = [
    "composer-idle",
    "composer-steer",
    "model-picker",
    "task-crumbs",
    "toast-update",
    "question-dock",
    "settings-rows",
  ];
  for (const width of [1280, 600]) {
    for (const scene of collapsedScenes) {
      assert(
        registry.frames[`${scene}@${width}`]?.["right-rail"]?.length,
        `Missing collapsed rail in ${scene}@${width}`,
      );
    }
    assertEquals(
      registry.frames[`sidebar@${width}`]?.["right-rail"],
      undefined,
    );
  }
  let checked = 0;
  for (const [key, regions] of Object.entries(registry.frames)) {
    const [scene, size] = key.split("@");
    const width = Number(size);
    validateRegions(width, registry.height, regions);
    // Cover the physical column, not today's icon-list height. Existing
    // top-layer popup/toast envelopes keep their original pixel ownership.
    const rail = regions["right-rail"];
    if (!rail) continue;
    const contains = (parts: Regions[string], x: number, y: number) =>
      parts.some(([a, b, w, h]) => x >= a && x < a + w && y >= b && y < b + h);
    const others = Object.entries(regions).filter(([id]) => id !== "right-rail")
      .flatMap(([, parts]) => parts);
    for (let y = 0; y < registry.height; y++) {
      for (let x = width - 48; x < width; x++) {
        assertEquals(
          contains(rail, x, y),
          !contains(others, x, y),
          `${scene}@${width}: ${x},${y}`,
        );
      }
    }
    assert(
      rail.every(([x, y, w, h]) =>
        x >= width - 48 && x + w <= width && y >= 0 &&
        y + h <= registry.height
      ),
    );
    const before: Frame = {
      width,
      height: registry.height,
      data: new Uint8Array(width * registry.height * 4),
    };
    const data = before.data.slice();
    const points = new Set([
      ...(contains(rail, width - 30, 206) ? [`${width - 30},206`] : []),
      ...rail.flatMap((
        [x, y, w, h],
      ) => [`${x},${y}`, `${x + w - 1},${y + h - 1}`]),
    ]);
    for (const point of points) {
      const [x, y] = point.split(",").map(Number);
      data[(y * width + x) * 4] = 1;
    }
    const after = { ...before, data };
    const result = compareFrames(before, after, regions);
    assertEquals(Object.keys(result.changed), ["right-rail"]);
    assertEquals(result.changed["right-rail"].count, points.size);
    assertEquals(
      regionVerdict(result.changed, new Set(["right-rail"]), {
        edited: true,
        matchesCapture: true,
      }),
      [],
    );
    data[(206 * width + width - 49) * 4] = 1;
    const spill = compareFrames(before, after, regions);
    const outside = Object.keys(spill.changed).filter((id) =>
      id !== "right-rail"
    );
    assertEquals(outside.length, 1);
    assertEquals(spill.changed[outside[0]].count, 1);
    assertEquals(
      regionVerdict(spill.changed, new Set(["right-rail"]), {
        edited: true,
        matchesCapture: true,
      }),
      [{ id: outside[0], reason: "undeclared" }],
    );
    checked++;
  }
  assert(checked >= 14);
});
