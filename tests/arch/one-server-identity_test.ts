// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { uiSources } from "./analysis.ts";
import { components, secondShape } from "./one-status-shape.ts";

const serverIdentity = {
  "otk-server-identity": `${components}ServerIdentity.tsx`,
  "otk-server-label": `${components}ServerIdentity.tsx`,
};

Deno.test("D85: connection and server-check headers share one server identity face", async () => {
  const copies = [...await uiSources()].flatMap(([path, text]) =>
    path.endsWith(".tsx") ? secondShape(path, text, serverIdentity) : []
  );
  assertEquals(copies, []);
  assertEquals(
    secondShape(
      "Fixture.tsx",
      '<div class={["otk-server-identity", extra]}>{label}</div>',
      serverIdentity,
    ),
    ["Fixture.tsx:1: otk-server-identity"],
  );
  assertEquals(
    secondShape(
      "Fixture.tsx",
      '<ServerIdentity layout="subgrid" heading="h3" label={label} />',
      serverIdentity,
    ),
    [],
  );
});
