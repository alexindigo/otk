// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { uiSources } from "./analysis.ts";
import { components, secondShape } from "./one-status-shape.ts";

const charts = {
  "otk-context-bar": `${components}ScalarMeter.tsx`,
  "otk-usage-context-bar": `${components}ScalarMeter.tsx`,
  "otk-work-strip-segment": `${components}WorkStrip.tsx`,
  "otk-work-strip-track": `${components}WorkStrip.tsx`,
  "otk-dot-rail": `${components}DotRail.tsx`,
  "otk-dot-rail-light": `${components}DotRail.tsx`,
  "otk-dot-rail-charge": `${components}DotRail.tsx`,
};

Deno.test("D85: scalar meters, work strips and stage rails each have one face", async () => {
  const copies = [...await uiSources()].flatMap(([path, text]) =>
    path.endsWith(".tsx") ? secondShape(path, text, charts) : []
  );
  assertEquals(copies, []);
});

Deno.test("D85: reject a second scalar track, segment or rail; accept the distinct chart owners", () => {
  assertEquals(
    secondShape(
      "Fixture.tsx",
      `const mark = "otk-dot-rail";
      <><span class="otk-context-bar" /><i class={[mark]} /><b class="otk-work-strip-segment" /></>`,
      charts,
    ),
    [
      "Fixture.tsx:2: otk-context-bar",
      "Fixture.tsx:2: otk-dot-rail",
      "Fixture.tsx:2: otk-work-strip-segment",
    ],
  );
  assertEquals(
    secondShape(
      "Fixture.tsx",
      '<><ScalarMeter variant="context" /><WorkStrip runs={runs} /><DotRail variant="check" check={check} /></>',
      charts,
    ),
    [],
  );
});
