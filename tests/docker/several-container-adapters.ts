// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { stringify } from "@std/toml";
import {
  recordedDockerProfiles,
  runPodman,
  SHIPPED_TEMPLATE,
} from "@otk/containers";
import type { ContentSession, SessionListPage } from "@otk/protocol";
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
import { resources, tempDir, withResources } from "../support/resources.ts";
import { waitFor } from "../support/wait-for.ts";
import { fakeAcp } from "./fake-acp.ts";

const shipped = composition.secondary.kind;
const agent = containerAgent();
const extra = agent.registration.kind;

async function podman(...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await runPodman(args);
  if (code) throw new Error(`Podman ${args[0]}: ${stderr}`);
  return stdout.trim();
}

/** The shipped image plus the program that the shipped adapter needs. */
async function buildImage(): Promise<string> {
  const image = `localhost/otk-several-adapters:${crypto.randomUUID()}`;
  const root = await tempDir("several-adapters-image-");
  const entry = composition.secondary.executable;
  await Deno.writeTextFile(join(root, entry), fakeAcp, { mode: 0o755 });
  await Deno.writeTextFile(
    join(root, "Containerfile"),
    `FROM ${SHIPPED_TEMPLATE.image}\nCOPY ${entry} /usr/local/bin/${entry}\n`,
  );
  await podman("build", "--tag", image, root);
  resources().defer("remove the test image", async () => {
    await podman("rmi", image);
  });
  // Rootless storage may copy the image once for the container's user. Do it
  // here, so the first session does not wait for it.
  await podman("run", "--rm", "--userns=keep-id", image, "true");
  return image;
}

async function writeTemplate(image: string, project: string): Promise<string> {
  const env = Deno.env.toObject();
  const directory = join(
    env.XDG_CONFIG_HOME || join(env.HOME, ".config"),
    "otk/templates",
  );
  await Deno.mkdir(directory, { recursive: true });
  const name = `several-${crypto.randomUUID()}`;
  const file = join(directory, `${name}.toml`);
  await Deno.writeTextFile(
    file,
    stringify({
      ...SHIPPED_TEMPLATE,
      image,
      name,
      mounts: [project],
      shared: [],
    }),
    { createNew: true },
  );
  resources().defer("remove the test template", () => Deno.remove(file));
  return name;
}

async function removeContainers(statePath: string): Promise<void> {
  const profiles = await recordedDockerProfiles(
    statePath,
    Deno.env.toObject(),
    () => {},
  );
  for (const { key, dataDir } of profiles) {
    await podman("rm", "-f", "--ignore", "--time=0", `otk-oc-${key}`);
    await Deno.remove(dataDir, { recursive: true });
  }
}

Deno.test("two container adapters run side by side in one container", () =>
  withResources("several container adapters", async () => {
    assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
    const root = await tempDir("several-adapters-");
    const project = join(root, "project");
    const settings = cfg();
    settings.adapters = { override: false, enabled: [] };
    settings.auth.type = "none";
    settings.server.port = 0;
    settings.state.path = join(root, "state");
    await Deno.mkdir(project);
    await Deno.mkdir(settings.state.path);
    const db = new OtkDb(settings.state.path, [adapterSettingsMigrations], {
      busyms: 5000,
    });
    try {
      new AdapterSettingsStore(db).initialize(
        new Map([
          ...composition.hostKinds.map((kind) => [kind, false] as const),
          [shipped, true],
          [extra, true],
        ]),
        1,
      );
    } finally {
      db.close();
    }
    const template = await writeTemplate(await buildImage(), project);
    resources().defer(
      "remove the test containers",
      () => removeContainers(settings.state.path),
      60_000,
    );

    type App = Awaited<ReturnType<typeof bootContainerAdapters>>;
    const boot = () =>
      bootContainerAdapters(
        settings,
        [agent.registration],
        project,
        300_000,
      );
    const serving = (app: App, kind: string) =>
      waitFor(
        () => app.adapters().find((row) => row.adapterKind === kind),
        (row) => row?.status === "connected",
        120_000,
      ).then((row) => row!.id);
    const create = async (app: App, slot?: string) => {
      const { session } = await app.client.rpc<{ session: ContentSession }>(
        "tasks.createSession",
        { directory: project, ...(slot && { slot }) },
      );
      return session;
    };
    const listed = async (app: App) =>
      (await app.client.rpc<SessionListPage>("sessions.list", {
        directory: project,
        parentID: null,
      })).items.map(({ id }) => id).sort();
    const starts = () => agent.events.filter(({ event }) => event === "start");

    const first = await boot();
    await first.client.rpc("execution.set", {
      scope: { kind: "other", id: "other" },
      mode: "container",
      template,
    });
    // Without a primary adapter the first registered one serves the container.
    const one = await create(first);
    const ids = {
      shipped: await serving(first, shipped),
      extra: await serving(first, extra),
    };
    assertEquals(one.owner, ids.shipped);
    const two = await create(first, extra);
    assertEquals(two.owner, ids.extra);
    await waitFor(() => listed(first), (now) => now.length === 2);
    const all = await listed(first);
    assertEquals(all, [one.id, two.id].sort());
    const [profile] = await recordedDockerProfiles(
      settings.state.path,
      Deno.env.toObject(),
      () => {},
    );
    const container = `otk-oc-${profile.key}`;
    const state = () =>
      podman(
        "inspect",
        "--format",
        "{{.Id}} {{.State.Running}} {{.State.StartedAt}}",
        container,
      );
    const running = await state();
    assertEquals(starts().map(({ place }) => place), [profile.key]);

    // Off and on again, live: the other adapter and the container stay.
    await first.client.rpc("adapters.set", {
      kind: shipped,
      enabled: false,
      force: true,
    });
    await waitFor(() => listed(first), (now) => now.length === 1);
    assertEquals(await listed(first), [two.id]);
    assertEquals(await serving(first, extra), ids.extra);
    await first.client.rpc("adapters.set", { kind: shipped, enabled: true });
    assertEquals(await serving(first, shipped), ids.shipped);
    await waitFor(() => listed(first), (now) => now.length === 2);
    assertEquals(await state(), running);
    // The adapter that was switched on last is still the first in order.
    const three = await create(first);
    assertEquals(three.owner, ids.shipped);

    // A forgotten adapter no longer hears about the container.
    await first.client.rpc("adapters.set", {
      kind: extra,
      enabled: false,
      force: true,
    });
    await waitFor(
      () => agent.events.at(-1),
      (last) => last?.event === "stop",
    );
    const before = starts().length;
    await podman("restart", "--time=1", container);
    await waitFor(
      () => first.adapters().find((row) => row.id === ids.shipped),
      (row) => row?.status !== "connected",
    );
    await serving(first, shipped);
    assertEquals(starts().length, before);
    await first.client.rpc("adapters.set", { kind: extra, enabled: true });
    assertEquals(await serving(first, extra), ids.extra);
    assertEquals(starts().length, before + 1);
    // An enabled one does: it starts again in the next epoch.
    const { epoch } = starts().at(-1)!;
    assert(epoch !== undefined);
    await podman("restart", "--time=1", container);
    await waitFor(
      () => starts().at(-1)!.epoch!,
      (now) => now > epoch,
      60_000,
    );
    await serving(first, extra);
    await serving(first, shipped);
    const kept = [one.id, two.id, three.id].sort();
    await waitFor(() => listed(first), (now) => now.length === kept.length);
    assertEquals(await listed(first), kept);
    await first.stop();

    const second = await boot();
    assertEquals(await serving(second, shipped), ids.shipped);
    assertEquals(await serving(second, extra), ids.extra);
    await waitFor(() => listed(second), (now) => now.length === kept.length);
    assertEquals(await listed(second), kept);
    assertEquals((await create(second)).owner, ids.shipped);
    await second.stop();
  }));
