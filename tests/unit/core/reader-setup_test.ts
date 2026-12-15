// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
} from "@std/assert";
import { prepareReaderSetup } from "../../../core/digest/reader-setup.ts";

Deno.test("reader setup delivers only detached data and never invokes getters", async function testSetup() {
  const call = { signal: new AbortController().signal };
  const setup = { directory: "/native", settings: [true, { limit: 5 }] };
  const copy = await prepareReaderSetup({
    setup(input, received) {
      assertEquals(input, {});
      assertEquals(received, call);
      return Promise.resolve({ setup });
    },
  }, call);
  assertEquals(copy, setup);
  assertNotStrictEquals(copy, setup);
  let accessed = false;
  const invalid = [new AbortController(), { nested: () => {} }, {
    get reader() {
      accessed = true;
      return "secret";
    },
  }];
  for (const setup of invalid) {
    await assertRejects(
      () =>
        prepareReaderSetup({ setup: () => Promise.resolve({ setup }) }, call),
      TypeError,
      "Reader setup must contain only plain data",
    );
  }
  assertEquals(accessed, false);
});

Deno.test("setup completed after cancellation cannot start a reader generation", async function testCancelledSetup() {
  const controller = new AbortController();
  const setup = Promise.withResolvers<{ setup: unknown }>();
  const pending = prepareReaderSetup({ setup: () => setup.promise }, {
    signal: controller.signal,
  });
  controller.abort();
  setup.resolve({ setup: { directory: "/native" } });
  await assertRejects(() => pending, DOMException);
});
