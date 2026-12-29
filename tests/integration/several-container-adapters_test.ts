// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { createDockerProfile, SHIPPED_TEMPLATE } from "@otk/containers";
import type { AdapterSettingsSnapshot } from "@otk/protocol";
import {
  adapterSettingsMigrations,
  AdapterSettingsStore,
  OtkDb,
} from "@otk/store";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};
import { cfg } from "../support/config.ts";
import { bootContainerAdapters } from "../support/container-adapters.ts";
import { containerAgent } from "../support/container-agent.ts";
import { resources, tempDir, test } from "../support/resources.ts";
import { waitFor } from "../support/wait-for.ts";

const shipped = composition.secondary.kind;

function setEnvironment(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    const previous = Deno.env.get(key);
    Deno.env.set(key, value);
    resources().defer(
      `restore ${key}`,
      () =>
        previous === undefined
          ? Deno.env.delete(key)
          : Deno.env.set(key, previous),
    );
  }
}

/** A search path on which Podman answers that no container exists. */
async function withoutContainers(root: string): Promise<string> {
  const bin = join(root, "bin");
  await Deno.mkdir(bin);
  await Deno.writeTextFile(join(bin, "podman"), "#!/bin/sh\nexit 1\n", {
    mode: 0o755,
  });
  return `${bin}:${Deno.env.get("PATH") ?? ""}`;
}

/** An install with one recorded container profile and saved adapter settings. */
async function installation(saved: ReadonlyMap<string, boolean>) {
  const root = await tempDir("several-adapters-");
  const project = join(root, "project"), state = join(root, "state");
  await Promise.all([Deno.mkdir(project), Deno.mkdir(state)]);
  // HOME stays: OTK's signing broker may still use it after stop() returns.
  const env = {
    HOME: Deno.env.get("HOME")!,
    XDG_DATA_HOME: join(root, "data"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "native-state"),
  };
  setEnvironment({ ...env, PATH: await withoutContainers(root) });
  const profile = await createDockerProfile(
    { ...SHIPPED_TEMPLATE, mounts: [project], shared: [] },
    { kind: "program", id: "work" },
    1,
    state,
    env,
    () => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
  );
  const db = new OtkDb(state, [adapterSettingsMigrations], { busyms: 5000 });
  try {
    new AdapterSettingsStore(db).initialize(saved, 1);
  } finally {
    db.close();
  }
  const settings = cfg();
  settings.adapters = { override: false, enabled: [] };
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = state;
  return { settings, place: profile.key };
}

const hostsOff = composition.hostKinds.map((kind) => [kind, false] as const);

test("two container adapters are listed, switch live and keep their instance IDs across a restart", async function twoAdapters() {
  const agent = containerAgent();
  const extra = agent.registration.kind;
  const { settings, place } = await installation(
    new Map([...hostsOff, [shipped, true], [extra, true]]),
  );
  const boot = () => bootContainerAdapters(settings, [agent.registration]);
  const ids = (app: Awaited<ReturnType<typeof boot>>) =>
    new Map(app.adapters().map(({ adapterKind, id }) => [adapterKind, id]));

  const first = await boot();
  const { items } = await first.client.rpc<AdapterSettingsSnapshot>(
    "adapters.list",
    {},
  );
  assertEquals(
    items.map(({ kind, enabled, applied }) => [kind, enabled, applied]),
    [...hostsOff.map(([kind]) => [kind, false, false]), [shipped, true, true], [
      extra,
      true,
      true,
    ]],
  );
  assertEquals(
    first.adapters().map(({ adapterKind, displayName, profileID }) => [
      adapterKind,
      displayName,
      profileID,
    ]),
    [
      [shipped, composition.secondary.displayName, place],
      [extra, "Fixture Agent", place],
    ],
  );
  const original = ids(first);
  assertEquals(new Set(original.values()).size, 2);

  // A container that is still starting is active work, which force cannot skip.
  await waitFor(
    () => first.adapters().map(({ container }) => container?.status),
    (now) => now.every((status) => status !== "starting"),
  );
  for (const [kind, other] of [[shipped, extra], [extra, shipped]]) {
    // No container exists here, so OTK cannot prove that the adapter is idle.
    await first.client.rpc("adapters.set", {
      kind,
      enabled: false,
      force: true,
    });
    await waitFor(() => ids(first), (now) => now.size === 1);
    assertEquals(ids(first), new Map([[other, original.get(other)!]]));
    await first.client.rpc("adapters.set", { kind, enabled: true });
    await waitFor(() => ids(first), (now) => now.size === 2);
    assertEquals(ids(first).get(kind), original.get(kind));
    assertEquals(ids(first).get(other), original.get(other));
  }
  await first.stop();

  const second = await boot();
  assertEquals([...ids(second)], [
    [shipped, original.get(shipped)!],
    [extra, original.get(extra)!],
  ]);
  await second.stop();
});

test("an adapter that is new to an install with saved settings stays off until it is switched on", async function newlyShipped() {
  const agent = containerAgent();
  const extra = agent.registration.kind;
  const { settings } = await installation(
    new Map([...hostsOff, [shipped, true]]),
  );
  const boot = () => bootContainerAdapters(settings, [agent.registration]);
  const kinds = (app: Awaited<ReturnType<typeof boot>>) =>
    app.adapters().map(({ adapterKind }) => adapterKind);

  // Production passes no extra registration and knows only the shipped one.
  const plain = await bootContainerAdapters(settings, []);
  assertEquals(kinds(plain), [shipped]);
  const [id] = plain.adapters().map(({ id }) => id);
  assert(id);
  await plain.stop();

  const first = await boot();
  assertEquals(kinds(first), [shipped]);
  assertEquals(first.adapters()[0].id, id);
  await first.client.rpc("adapters.set", { kind: extra, enabled: true });
  await waitFor(() => kinds(first), (now) => now.length === 2);
  await first.stop();

  const second = await boot();
  assertEquals(kinds(second), [shipped, extra]);
  assertEquals(second.adapters()[0].id, id);
  await second.stop();
});
