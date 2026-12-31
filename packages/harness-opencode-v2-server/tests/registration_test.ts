// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { test } from "../../../tests/support/resources.ts";
import { registration } from "../registration.ts";

test("V2 registration declares live settlement confirmation support", () => {
  const { harness, messages } = cfg();
  assertEquals(
    registration({ serviceFile: "", harness, messages }).supportsSettlement,
    true,
  );
});
