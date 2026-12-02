// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch } from "@std/assert";
import { BROWSER_TEXT_SIZE_KEY, createTextSize, TEXT_SIZES } from "../mod.ts";

function profile(value?: string) {
  const items = new Map<string, string>();
  if (value !== undefined) items.set(BROWSER_TEXT_SIZE_KEY, value);
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  };
  return storage;
}

Deno.test("Text size adopts a valid legacy value into only an empty profile", () => {
  const storage = profile();
  assertEquals(createTextSize({ storage, legacySeed: "125" }).value, "125");
  assertEquals(storage.getItem(BROWSER_TEXT_SIZE_KEY), "125");
  assertEquals(createTextSize({ storage, legacySeed: "90" }).value, "125");
  assertEquals(
    createTextSize({ storage: profile(""), legacySeed: "125" }).value,
    "100",
  );
  assertEquals(
    createTextSize({ storage: profile(), legacySeed: "200" }).value,
    "100",
  );
});

Deno.test("Text size publishes and persists the existing five choices", () => {
  const storage = profile();
  const owner = createTextSize({ storage });
  const values: string[] = [];
  const stop = owner.subscribe((value) => values.push(value));
  for (const value of TEXT_SIZES) owner.set(value);
  stop();
  assertEquals(values, [...TEXT_SIZES]);
  assertEquals(createTextSize({ storage }).value, "150");
});

Deno.test("Text size reports unavailable storage and starts at the default", () => {
  const fail = (): never => {
    throw new Error("blocked");
  };
  for (
    const storage of [null, { getItem: fail, setItem: fail }, {
      getItem: () => null,
      setItem: fail,
    }]
  ) {
    const diagnostics: unknown[] = [];
    const owner = createTextSize({
      storage,
      legacySeed: "125",
      diagnostic: (error) => diagnostics.push(error),
    });
    assertEquals(owner.value, "100");
    owner.set("110");
    assertEquals(owner.value, "110");
    assertEquals(diagnostics.length, 1);
    assertMatch(String(diagnostics[0]), /Browser storage is unavailable/);
  }
});
