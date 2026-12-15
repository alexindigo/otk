// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { derivedValue, knownDerived } from "../native-derived.ts";

Deno.test("V2 derived evidence advances only when value, source, or finality changes", () => {
  const first = knownDerived({ toolCount: 0 }, "initial", 0);
  assertStrictEquals(
    knownDerived({ toolCount: 0 }, "initial", 5, false, first),
    first,
  );
  const changed = knownDerived({ toolCount: 1 }, "initial", 5, false, first);
  const final = knownDerived({ toolCount: 1 }, "initial", 5, true, changed);
  const reconnected = knownDerived(
    { toolCount: 1 },
    "reconnected",
    5,
    true,
    final,
  );
  assertEquals(reconnected, {
    state: "known",
    value: { toolCount: 1 },
    final: true,
    witness: { source: "reconnected", revision: 3 },
  });
  assertEquals(derivedValue(reconnected), { toolCount: 1 });
  assertEquals(derivedValue({ state: "unavailable" }), undefined);
});
