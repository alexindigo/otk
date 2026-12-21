// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  createScrollGeometryPublisher,
  scrollbarGeometry,
  scrollbarPosition,
  type ScrollRegionGeometry,
} from "../components/scrollbar.ts";

Deno.test("scrollbar geometry and drag share the same proportional range", () => {
  assertEquals(scrollbarGeometry(200, 1000, 400, 200), {
    size: 40,
    offset: 80,
    travel: 160,
    maximum: 800,
  });
  assertEquals(scrollbarPosition(120, 200, 1000, 200), 600);
  assertEquals(scrollbarGeometry(200, 100, 0, 200), {
    size: 200,
    offset: 0,
    travel: 0,
    maximum: 0,
  });
  assertEquals(scrollbarPosition(-20, 200, 1000, 200), 0);
  assertEquals(scrollbarPosition(400, 200, 1000, 200), 800);
});

Deno.test("scroll geometry delivers its first commit and only changed samples thereafter", () => {
  const initial = { top: 0, height: 0, content: 0, left: 0, width: 0, wide: 0 };
  const samples: ScrollRegionGeometry[] = [];
  const publisher = createScrollGeometryPublisher(initial, (sample) => {
    samples.push(sample);
  });
  publisher.scrollLeft(0);
  assertEquals(samples, []);
  publisher.commit({ ...initial });
  publisher.commit({ ...initial });
  assertEquals(samples, [initial]);

  let expected = initial;
  for (const field of ["top", "height", "content", "width", "wide"] as const) {
    expected = { ...expected, [field]: expected[field] + 1 };
    publisher.commit(expected);
    publisher.commit({ ...expected });
    publisher.scrollLeft(expected.left);
  }
  publisher.scrollLeft(17);
  publisher.scrollLeft(17);
  publisher.commit({ ...expected, left: 17 });
  assertEquals(samples.length, 7);
  assertEquals(samples[0], initial);
  assertEquals(samples.at(-1), { ...expected, left: 17 });
});

Deno.test("scroll geometry retains native horizontal input without replacing the first commit", () => {
  const initial = { top: 0, height: 0, content: 0, left: 0, width: 0, wide: 0 };
  const samples: ScrollRegionGeometry[] = [];
  const publisher = createScrollGeometryPublisher(initial, (sample) => {
    samples.push(sample);
  });
  publisher.scrollLeft(12);
  publisher.commit({ ...initial, left: 12 });
  publisher.scrollLeft(12);
  assertEquals(samples, [{ ...initial, left: 12 }, { ...initial, left: 12 }]);
});
