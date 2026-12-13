// SPDX-License-Identifier: LGPL-3.0-only
import { runPodman, SHIPPED_TEMPLATE } from "@otk/harness-opencode-docker";
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { OtkDb, programsMigrations, ProgramStore } from "@otk/store";
import { isAbsolute, join } from "@std/path";
import type { FakeLlm } from "./fake-llm.ts";
import { resources, tempDir } from "./resources.ts";
import { SidecarTest, sourceSidecarArgs } from "./sidecar.ts";
import { nativeCommand } from "./native-environment.ts";
import { WsClient } from "./ws-client.ts";

export async function dockerPodman(...args: string[]): Promise<string> {
  const value = await runPodman(args);
  if (value.code) throw new Error(`Podman ${args[0]}: ${value.stderr}`);
  return value.stdout.trim();
}

async function clearFixturePath(path: string, uid: number, readOnly = false) {
  const hasDifferentOwner = async (entry: string): Promise<boolean> => {
    const stat = await Deno.lstat(entry);
    if (stat.uid !== uid) return true;
    if (stat.isDirectory) {
      for await (const child of Deno.readDir(entry)) {
        if (await hasDifferentOwner(join(entry, child.name))) return true;
      }
    }
    return false;
  };
  let needsNamespace = false;
  try {
    const stat = await Deno.lstat(path);
    if (readOnly && stat.isDirectory && stat.uid === uid) {
      await Deno.chmod(path, 0o700);
    }
    needsNamespace = await hasDifferentOwner(path);
    if (!needsNamespace) await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
    needsNamespace = true;
  }
  if (needsNamespace) {
    console.warn(
      `Docker fixture found a different UID or inaccessible files at ${path}; cleaning with podman unshare`,
    );
    await dockerPodman("unshare", "rm", "-rf", "--", path);
  }
  return needsNamespace;
}

export function storeContainer(
  statePath: string,
  enabled: boolean,
  template: string,
) {
  const store = new OtkDb(statePath, [programsMigrations], { busyms: 5000 });
  try {
    new ProgramStore(store).setContainer(
      OTHER_CONTAINER_PROGRAM,
      enabled,
      template,
    );
  } finally {
    store.close();
  }
}

export async function dockerSidecar(
  provider: FakeLlm,
  directory: string,
  enabled = true,
  startLegacy = true,
) {
  if (Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE") !== "1") {
    throw new Error(
      "test:docker deletes Other's instance and pinned releases; use only a disposable VM and set OTK_DOCKER_TEST_DISPOSABLE=1",
    );
  }
  const root = await tempDir("opencode-docker-");
  const home = Deno.env.get("HOME")!;
  // Keep the real XDG roots so Podman in the child and fixture resolve the
  // same store and configuration. Only the OTK state DB stays test-private.
  const xdg = Deno.env.get("XDG_DATA_HOME") || join(home, ".local/share");
  if (!isAbsolute(home) || !isAbsolute(xdg)) {
    throw new Error("Expected absolute HOME and XDG data paths");
  }
  const uid = (await Deno.stat(home)).uid!;
  const config = join(home, ".config/opencode");
  const data = join(xdg, "otk/instances", OTHER_CONTAINER_PROGRAM);
  const privateHome = join(data, "home");
  const db = join(privateHome, ".local/share/opencode/opencode.db");
  const cache = join(
    xdg,
    `otk/releases/${SHIPPED_TEMPLATE.opencode.version}-${SHIPPED_TEMPLATE.claude.version}`,
  );
  const name = `otk-oc-${OTHER_CONTAINER_PROGRAM}`;
  const list = () =>
    dockerPodman(
      "ps",
      "-a",
      "--filter",
      `label=otk.instance=${OTHER_CONTAINER_PROGRAM}`,
      "--format",
      "{{.ID}}",
      "--no-trunc",
    );
  const cleanup = async () => {
    const ids = (await list()).split("\n").filter(Boolean);
    for (const id of ids) {
      const labels = JSON.parse(
        await dockerPodman(
          "container",
          "inspect",
          "--format",
          "{{json .Config.Labels}}",
          id,
        ),
      );
      if (
        labels["otk.instance"] !== OTHER_CONTAINER_PROGRAM ||
        labels["otk.data"] !== data
      ) {
        throw new Error(
          `Refusing to remove ${id}: Other's ownership labels do not match this fixture`,
        );
      }
    }
    for (const id of ids) {
      await dockerPodman("rm", "--force", "--ignore", id);
    }
    const neededNamespace = await clearFixturePath(data, uid);
    await clearFixturePath(cache, uid, true);
    if (neededNamespace) {
      throw new Error(`Instance cleanup at ${data} required podman unshare`);
    }
    return ids;
  };
  await cleanup();
  resources().defer("clean Other's container and guest-only data", async () => {
    await cleanup();
    if (await dockerPodman("ps", "-aq", "--filter", "label=otk.instance")) {
      throw new Error("An OTK container remains after fixture cleanup");
    }
  }, 20_000);
  await Deno.mkdir(join(home, "Projects"), { recursive: true });
  await Deno.mkdir(config, { recursive: true });
  await Deno.mkdir(join(root, "tmp"));
  // The shipped template uses this actual HOME-relative directory; do not
  // replace an inherited file. Qualification only uses the disposable guest.
  const opencodeConfig = join(config, "opencode.json");
  await Deno.writeTextFile(
    opencodeConfig,
    JSON.stringify({
      model: "fake/scripted",
      providers: {
        fake: {
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: {
            baseURL: `http://${provider.hostname}:${provider.port}/v1`,
            apiKey: "fixture",
          },
          models: { scripted: { name: "scripted" } },
        },
      },
    }),
    { createNew: true },
  );
  resources().defer(
    "remove guest-only shared OpenCode fixture config",
    () => Deno.remove(opencodeConfig),
  );
  const app = await SidecarTest.start(
    {
      root,
      directory,
      db: "",
      url: "http://127.0.0.1:1",
    },
    {},
    {
      container: true,
      beforeStart: (path) =>
        storeContainer(path, enabled, SHIPPED_TEMPLATE.name),
    },
  );
  const bind = async (state = app.statePath) => {
    await Deno.mkdir(join(data, "otk"), { recursive: true, mode: 0o700 });
    const bin = Deno.env.get("OTK_TEST_BINARY");
    return await nativeCommand(bin ?? Deno.execPath(), {
      args: [
        ...(bin ? [] : sourceSidecarArgs(true)),
        "bind-legacy-other",
        state,
      ],
      env: {
        XDG_RUNTIME_DIR: Deno.env.get("XDG_RUNTIME_DIR"),
        DBUS_SESSION_BUS_ADDRESS: Deno.env.get("DBUS_SESSION_BUS_ADDRESS"),
      },
    }).output();
  };
  if (startLegacy && enabled) {
    await app.restart(async () => {
      const result = await bind();
      if (!result.success) {
        throw new Error(new TextDecoder().decode(result.stderr));
      }
    });
    const ws = new WsClient(app.url);
    await ws.connect(directory);
    await ws.rpc("programs.container.start", { program: "other" });
    await ws.close();
  }
  return {
    app,
    db,
    cache,
    name,
    list,
    directory,
    config,
    privateHome,
    uid,
    bind,
  };
}
