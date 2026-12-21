// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ExecutionProfile, HarnessInstance } from "@otk/protocol";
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

Deno.test("program account places use only connected provider-capable instances", async () => {
  const { providerInstanceForPlace, executionAccountPlace } = await import(
    "../harnesses.ts"
  );
  const host: HarnessInstance = {
    id: "host",
    label: "Host",
    kind: "test",
    status: "connected",
    version: "fake",
    capabilities: ["providers"],
  };
  const container = { ...host, id: "container-adapter", place: "work" };
  const rows: HarnessInstance[] = [
    { ...container, id: "connecting", status: "connecting" },
    { ...container, id: "unrelated", capabilities: [] },
    container,
    host,
  ];
  assertEquals(providerInstanceForPlace(rows, "host"), host);
  assertEquals(providerInstanceForPlace(rows, "work"), container);
  assertEquals(providerInstanceForPlace(rows, "missing"), undefined);
  const profile: ExecutionProfile = {
    key: "profile",
    instance: "work",
    label: "Work",
    template: "debian",
    templateLabel: "Debian",
    scope: { kind: "program", id: "work" },
    scopes: [],
    status: "running",
    sessions: 0,
    controls: false,
  };
  assertEquals(executionAccountPlace({ mode: "host" }, undefined), "host");
  assertEquals(executionAccountPlace(undefined, profile), "work");
  assertEquals(
    executionAccountPlace({ mode: "container", template: "debian" }, profile),
    "work",
  );
  assertEquals(
    executionAccountPlace(undefined, { ...profile, status: "stopped" }),
    undefined,
  );
});
