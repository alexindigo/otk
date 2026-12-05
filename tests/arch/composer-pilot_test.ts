// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources } from "./analysis.ts";
import { checkReferences, pilot } from "./composer-references_test.ts";

Deno.test("D113 composer pilot functions have product references", async () => {
  const result = checkReferences(await productionSources(), pilot);
  assertEquals(
    result.unreferenced,
    [],
    `${result.checked} composer functions checked`,
  );
});
