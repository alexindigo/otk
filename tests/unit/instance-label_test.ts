// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { type HarnessInstance, instanceLabel } from "@otk/protocol";

const target = (id: string): HarnessInstance => ({
  id,
  label: id,
  kind: id === "host" ? "opencode-v2-server" : "opencode-in-docker",
  status: "connected",
  version: "fake",
  capabilities: ["providers"],
});
const dev = target("p-91d9b29153578c8b4362");
const legacy = target("other");
const host = target("host");
const profile = {
  instance: dev.id,
  label: "atmosphera-dev",
  templateLabel: "Dev agents",
  status: "stopped",
} as const;

Deno.test("instance labels never fall back to a routing ID", () => {
  assertEquals(instanceLabel(host), "This machine");
  assertEquals(instanceLabel({ ...host, id: "" }), "This machine");
  assertEquals(
    instanceLabel(legacy, profile, true),
    "Unassigned container (legacy)",
  );
  assertEquals(instanceLabel(dev), "Container");
  assertEquals(instanceLabel(undefined), "Agent service");
});

Deno.test("container labels use the current owner name, recorded recipe and own state", () => {
  assertEquals(instanceLabel(dev, profile), "atmosphera-dev: Dev agents");
  assertEquals(
    instanceLabel(undefined, profile, true),
    "atmosphera-dev: Dev agents (Stopped)",
  );
  const running = { ...dev, container: { status: "running" } } as const;
  assertEquals(
    instanceLabel(running, profile, true),
    "atmosphera-dev: Dev agents (Running)",
  );
  const starting = { ...dev, container: { status: "starting" } } as const;
  assertEquals(
    instanceLabel(starting, { ...profile, label: "QA" }, true),
    "QA: Dev agents",
  );
});
