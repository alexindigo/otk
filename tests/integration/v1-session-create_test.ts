// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createDuringHeldResync } from "../support/cold-session-create.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { v1NativeTests } from "../support/native-contract.ts";
import { OpencodeTest } from "../support/opencode.ts";

const test = v1NativeTests(
  "Stock V1 uses its own subscription and create API",
  [
    "tests/integration/v2-session-create_test.ts#OC2N1",
  ],
);

test("held native bootstrap admits a create and dispatches it once", async () => {
  const native = await OpencodeTest.start(new FakeLlm());
  const created = await createDuringHeldResync(native);
  assertEquals(created.directory, native.directory);
  assertEquals((await native.listSessions()).map(({ id }) => id), [created.id]);
});
