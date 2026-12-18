// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { uiSources } from "./analysis.ts";
import { components, secondShape } from "./one-status-shape.ts";

const lamps = {
  "otk-status-light": `${components}StatusLight.tsx`,
  "otk-lamp-orbit": `${components}StatusLight.tsx`,
  "otk-lamp-glow": `${components}StatusLight.tsx`,
  "otk-lamp-body": `${components}StatusLight.tsx`,
  "otk-lamp-shape": `${components}StatusLight.tsx`,
  "otk-connection-light": `${components}ConnectionLight.tsx`,
  "otk-connection-dot": `${components}ConnectionLight.tsx`,
  "otk-connection-shape": `${components}ConnectionLight.tsx`,
};

Deno.test("D85: entity lamps and connection lamps do not fork their templates", async () => {
  const copies = [...await uiSources()].flatMap(([path, text]) =>
    path.endsWith(".tsx") ? secondShape(path, text, lamps) : []
  );
  assertEquals(copies, []);
  assertEquals(
    secondShape(
      "Fixture.tsx",
      '<><span class="otk-lamp-body" /><span class="otk-connection-dot" /></>',
      lamps,
    ),
    ["Fixture.tsx:1: otk-lamp-body", "Fixture.tsx:1: otk-connection-dot"],
  );
  assertEquals(
    secondShape(
      "Fixture.tsx",
      "<><StatusLight state={own} /><StatusLight state={rollup} /><ConnectionLight connection={transport} /></>",
      lamps,
    ),
    [],
  );
});
