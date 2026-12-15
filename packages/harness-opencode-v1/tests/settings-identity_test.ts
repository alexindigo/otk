// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { settingsIdentity } from "../mod.ts";

Deno.test("V1 declares its settings identity and accepted runtime names", function declaresIdentity() {
  assertEquals(settingsIdentity, {
    kind: "opencode-v1",
    label: "OpenCode V1",
    description: "Connects to an existing V1 server.",
    runtimeKinds: ["opencode-v1", "opencode1"],
  });
});
