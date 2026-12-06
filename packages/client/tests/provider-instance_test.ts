// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { HarnessInstance } from "@otk/protocol";
import { defaultProviderInstance } from "../server-providers.ts";

Deno.test("legacy cannot become the Providers default, even for a legacy session", () => {
  const target = (id: string): HarnessInstance => ({
    id,
    label: id,
    kind: "test",
    status: "connected",
    version: "fake",
    capabilities: ["providers"],
  });
  const legacy = target("other"),
    dev = target("profile"),
    host = target("host");
  const roster = { default: legacy.id, instances: [legacy, dev, host] };
  assertEquals(defaultProviderInstance(roster, legacy), host);
  assertEquals(defaultProviderInstance(roster, dev), dev);
  assertEquals(
    defaultProviderInstance({ ...roster, instances: [legacy, dev] }),
    dev,
  );
  assertEquals(
    defaultProviderInstance({ ...roster, instances: [legacy] }),
    undefined,
  );
  assertEquals(
    defaultProviderInstance({ default: host.id, instances: [host] }),
    host,
  );
});
