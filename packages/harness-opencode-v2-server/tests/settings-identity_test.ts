// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { settingsIdentity } from "../mod.ts";

Deno.test("V2 declares its settings identity for host and container runtimes", function declaresIdentity() {
  assertEquals(settingsIdentity, {
    kind: "opencode-v2",
    label: "OpenCode V2",
    description: "Connects to a V2 server on the host or in a container.",
    runtimeKinds: ["opencode-v2-server", "opencode-in-docker"],
  });
});
