// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { createPreferenceChoices } from "@otk/client";
import type { ModelRef } from "@otk/protocol";
// The Solid browser build delegates object-form createStore to these signals.
// Deno's solid-js export instead selects the nonreactive server implementation.
import { createStore } from "@solidjs/signals";

for (const method of ["set", "save"] as const) {
  Deno.test(`preference choices ${method} retains a detached Solid store value`, async () => {
    const key = "models.favourite";
    const [source, update] = createStore({
      favourites: [{ provider: "fake", model: "existing" }],
    });
    const offered = method === "set"
      ? [{ provider: "fake", model: "added" }, ...source.favourites]
      : source.favourites;
    const expected = method === "set"
      ? [{ provider: "fake", model: "added" }, {
        provider: "fake",
        model: "existing",
      }]
      : [{ provider: "fake", model: "existing" }];
    const writes: unknown[] = [];
    const owner = createPreferenceChoices({
      persist: (key, value) => {
        writes.push({ key, value });
        return Promise.resolve();
      },
    });
    const saved = owner[method](key, offered);
    const pending = owner.pending(key);
    const published: ModelRef[] = owner.state.prefs[key];
    update((state) => {
      state.favourites[0].model = "changed in source";
    });
    await saved;
    assert(pending);
    assertEquals(offered.at(-1)?.model, "changed in source");
    assertEquals(structuredClone(published), expected);
    assertEquals(structuredClone(writes), [{ key, value: expected }]);
  });
}

Deno.test("D113: preference capture refuses before admission or publication", async () => {
  const key = "models.favourite";
  const captureError = new Error("Cannot read preference wire data");
  const throwing = Object.assign([{ provider: "fake", model: "existing" }], {
    toJSON() {
      throw captureError;
    },
  });
  const invalidWireValue = Object.assign(
    [{ provider: "fake", model: "existing" }],
    { toJSON: () => [{ provider: "fake" }] },
  );
  const failures: unknown[] = [];
  let admissions = 0, writes = 0;
  const owner = createPreferenceChoices({
    intent: () => {
      admissions++;
      return { clientID: "preference-test", key: String(admissions) };
    },
    persist: () => {
      writes++;
      return Promise.resolve();
    },
    failed: (key, cause) => failures.push({ key, cause }),
  });
  const before = owner.state.prefs;
  owner.set(key, throwing);
  assertEquals(failures, [{ key, cause: captureError }]);
  assertStrictEquals(
    await assertRejects(() => owner.save(key, throwing)),
    captureError,
  );
  await assertRejects(
    () => owner.save(key, invalidWireValue),
    TypeError,
    "Invalid captured preference value",
  );
  assertEquals(failures.length, 1);
  assertStrictEquals(owner.state.prefs, before);
  assertEquals([owner.pending(key), admissions, writes], [false, 0, 0]);
});
