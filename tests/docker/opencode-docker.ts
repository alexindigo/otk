// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  type ContentSession,
  type HistoryEntry,
  type MessagePage,
  type ProgramContainerStatus,
} from "@otk/protocol";
import { opencodeV2SessionID as ids } from "@otk/harness-opencode-v2-server";
import {
  createDockerHarness,
  createDockerProfile,
  dockerConfigForProfile,
  dockerPaths,
  SHIPPED_TEMPLATE,
} from "@otk/harness-opencode-docker";
import type { HarnessSink } from "@otk/harness";
import { TerminalSocket } from "@otk/client";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "@std/path";
import { stringify } from "@std/toml";
import { FakeLlm } from "../support/fake-llm.ts";
import {
  dockerPodman,
  dockerSidecar,
  storeContainer,
} from "../support/opencode-docker.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, tempDir, withResources } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";
import type { TerminalInfo } from "@otk/protocol";
import { verifyProviderRelay } from "./provider-relay.ts";

Deno.test("Providers sign in over real callbacks in isolated Podman and host mode", () =>
  withResources("provider relay browser", verifyProviderRelay));

Deno.test("Two profiles from one template launch together on distinct published ports", () =>
  withResources("parallel Docker profiles", async () => {
    assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
    const root = await tempDir("parallel-profiles-");
    const state = join(root, "state");
    const project = join(root, "project");
    await Deno.mkdir(project);
    const env = { HOME: Deno.env.get("HOME"), XDG_DATA_HOME: root };
    const template = { ...SHIPPED_TEMPLATE, mounts: [project], shared: [] };
    const profiles = await Promise.all(
      ["left", "right"].map((id) =>
        createDockerProfile(template, { kind: "program", id }, 1, state, env)
      ),
    );
    const cache = join(root, "otk/releases/2.2.6-2.1.323");
    resources().defer("make the fixture cache removable", async () => {
      try {
        await Deno.chmod(cache, 0o700);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    });
    const configs = profiles.map((profile) =>
      dockerConfigForProfile(profile, env)
    );
    const names = profiles.map(({ key }) => `otk-oc-${key}`);
    const uncalled = () => {
      throw new Error("Unexpected stock harness call");
    };
    const harnesses = configs.map((config) =>
      createDockerHarness({
        config,
        statePath: state,
        makeInner: () => ({
          core: {
            kind: "stock",
            version: "2.2.6",
            start: () => Promise.resolve(),
            stop: () => Promise.resolve(),
            subscriptions: uncalled,
            identities: uncalled,
            getSession: uncalled,
            listSessions: uncalled,
            listChildren: uncalled,
            listMessages: uncalled,
            createSession: uncalled,
          },
          capabilities: {},
        }),
      })
    );
    resources().defer(
      "detach and remove the two owned fixture containers",
      async () => {
        try {
          await Promise.all(harnesses.map((harness) => harness.core.stop()));
        } finally {
          await Promise.all(
            names.map((name) => dockerPodman("rm", "-f", "--ignore", name)),
          );
        }
      },
      20_000,
    );
    const starts = await Promise.allSettled(
      harnesses.map((harness) => harness.core.start({} as HarnessSink)),
    );
    for (const start of starts) {
      if (start.status === "rejected") throw start.reason;
    }
    const ports = await Promise.all(profiles.map(async (profile, i) => {
      const paths = dockerPaths(configs[i]);
      const service = JSON.parse(
        await Deno.readTextFile(paths.activeServiceFile),
      );
      const name = names[i];
      const container = JSON.parse(await dockerPodman("inspect", name))[0];
      const endpoint = await dockerPodman("port", name, "4096/tcp");
      assertEquals(service.url, `http://${endpoint}`);
      assertEquals(container.Config.Labels["otk.install"], profile.install);
      assertEquals(container.Config.Labels["otk.instance"], profile.key);
      assertEquals(
        container.Mounts.find((mount: { Destination: string }) =>
          mount.Destination === env.HOME
        ).Source,
        paths.home,
      );
      assertEquals(
        container.Mounts.find((mount: { Destination: string }) =>
          mount.Destination === "/usr/local/lib/otk/opencode"
        ).Source,
        join(cache, "opencode"),
      );
      assertEquals(
        (await fetch(`${service.url}/api/info`, {
          headers: {
            authorization: `Basic ${btoa(`opencode:${service.password}`)}`,
          },
        }).then((response) => response.json())).version,
        "2.2.6",
      );
      assertEquals(
        JSON.parse(
          await dockerPodman(
            "exec",
            name,
            "opencode",
            "api",
            "get",
            "/api/info",
          ),
        ).pid,
        service.pid,
      );
      console.log(
        `Profile ${profile.key}: authenticated API on ${endpoint}, private home and shared release verified`,
      );
      return endpoint;
    }));
    assert(ports[0] !== ports[1]);
  }));

async function assertOwner(path: string, uid: number) {
  const stat = await Deno.lstat(path);
  assertEquals(stat.uid, uid, `Unexpected owner of ${path}`);
  if (stat.isDirectory) {
    for await (const entry of Deno.readDir(path)) {
      await assertOwner(join(path, entry.name), uid);
    }
  }
}

Deno.test("Other starts the container on restart with live shared config and private retained history", () =>
  withResources("rootless Docker sidecar", async () => {
    assertEquals(
      await dockerPodman("info", "--format", "{{.Host.Security.Rootless}}"),
      "true",
    );
    const workspaces = join(Deno.env.get("HOME")!, "Projects");
    await Deno.mkdir(workspaces, { recursive: true });
    const project = await Deno.makeTempDir({
      dir: workspaces,
      prefix: "otk-docker-",
    });
    resources().defer(
      "remove fixture project",
      () => Deno.remove(project, { recursive: true }),
    );
    // Pasta has a private loopback; the fake model endpoint lives on the VM LAN.
    const interfaces = await new Deno.Command("ip", {
      args: ["-o", "-4", "addr", "show", "scope", "global"],
    }).output();
    assert(interfaces.success);
    const lan = new TextDecoder().decode(interfaces.stdout).match(
      /\binet (10\.\d+\.\d+\.\d+)\//,
    )?.[1];
    assert(lan, "The disposable Docker VM must have a private LAN address");
    const fake = new FakeLlm(lan);
    const a = await dockerSidecar(fake, project, false);
    const home = Deno.env.get("HOME")!;
    const sharedDirs = [];
    for (const base of [".local/state", ".local/share"]) {
      const parent = join(home, base);
      await Deno.mkdir(parent, { recursive: true });
      const dir = await Deno.makeTempDir({
        dir: parent,
        prefix: "otk-docker-",
      });
      sharedDirs.push(dir);
      resources().defer(
        "remove guest-only shared directory",
        () => Deno.remove(dir, { recursive: true }),
      );
    }
    const templateName = "opencode-docker-fixture";
    const templateDir = join(
      Deno.env.get("XDG_CONFIG_HOME") || join(home, ".config"),
      "otk/templates",
    );
    await Deno.mkdir(templateDir, { recursive: true });
    const template = join(templateDir, `${templateName}.toml`);
    await Deno.writeTextFile(
      template,
      stringify({
        ...SHIPPED_TEMPLATE,
        name: templateName,
        shared: [...SHIPPED_TEMPLATE.shared, ...sharedDirs],
      }),
      { createNew: true },
    );
    resources().defer(
      "remove guest-only container template",
      () => Deno.remove(template),
    );
    const health = async () => (await fetch(a.app.url + "/api/health")).json();
    const set = (
      enabled: boolean,
      template = templateName,
    ) =>
      a.app.restart(() => {
        storeContainer(a.app.statePath, enabled, template);
        return Promise.resolve();
      });
    assertEquals((await health()).harness.kind, "opencode-v1");
    assertEquals(await a.list(), "");
    const service = join(a.config, "service.json");
    const sentinel = '{"port":1,"password":"fixture-host-sentinel"}\n';
    await Deno.writeTextFile(service, sentinel, { createNew: true });
    resources().defer(
      "remove guest-only shared service sentinel",
      () => Deno.remove(service),
    );
    await set(true);
    await verifyWrapper(a.name, service, sentinel);
    async function connect(url: string) {
      const client = new WsClient(url);
      await client.connect(project);
      await client.wait((value) =>
        value.t === "harness" && value.state === "connected"
      );
      return client;
    }
    let left = await connect(a.app.url);
    async function create(client: WsClient, title: string) {
      return await client.rpc<ContentSession>("session.create", {
        directory: project,
        title,
      });
    }
    async function prompt(
      client: WsClient,
      sessionID: string,
      input: string,
      output: string,
    ) {
      client.lease({
        directory: project,
        selected: sessionID,
        crumbs: [],
        rows: [],
      });
      fake.queue({ chunks: [output] });
      await client.rpc("session.prompt", {
        sessionID,
        mode: "normal",
        parts: [{ kind: "text", text: input }],
        model: { provider: "fake", model: "scripted" },
      });
      await transcript(client, sessionID, output);
    }
    async function transcript(
      client: WsClient,
      sessionID: string,
      output: string,
    ) {
      return await waitFor(
        () => client.rpc<MessagePage>("session.messages", { sessionID }),
        (value) => JSON.stringify(value.items).includes(output),
        60_000,
      );
    }
    assertEquals((await health()).harness, {
      kind: "opencode-in-docker",
      version: "2.2.6",
    });
    const original = await (async () => {
      using db = new DatabaseSync(a.db, { readOnly: true });
      assertEquals(
        db.prepare("PRAGMA journal_mode").get()?.journal_mode,
        "wal",
      );
      assert((await Deno.stat(`${a.db}-wal`)).size > 32);
      assert((await Deno.stat(`${a.db}-shm`)).size > 0);
      const session = await create(left, "Private container session");
      const row = db.prepare("SELECT title FROM session_v2 WHERE id = ?").get(
        ids.decode(session.id),
      );
      assertEquals(row?.title, session.title);
      return session;
    })();
    await prompt(left, original.id, "dock-test prompt A", "dock-test output A");
    assert(fake.requests.length > 0);
    const history = await waitFor(
      () => left.rpc<HistoryEntry[]>("history.list", {}),
      (rows) => rows.some((row) => row.input === "dock-test prompt A"),
      60_000,
    );
    assert(history.some((row) => row.input === "dock-test prompt A"));
    const shared = join(a.config, `shared-${crypto.randomUUID()}`);
    await dockerPodman(
      "exec",
      a.name,
      "bash",
      "-c",
      'printf "container write\\n" > "$1"',
      "_",
      shared,
    );
    resources().defer(
      "remove guest-only shared test file",
      () => Deno.remove(shared),
    );
    assertEquals(await Deno.readTextFile(shared), "container write\n");
    await Deno.writeTextFile(`${shared}.next`, "host replacement\n");
    await Deno.rename(`${shared}.next`, shared);
    assertEquals(
      await dockerPodman("exec", a.name, "cat", shared),
      "host replacement",
    );
    assertEquals(await Deno.readTextFile(service), sentinel);

    const releaseFiles = [join(a.cache, "opencode"), join(a.cache, "claude")];
    const cacheState = () =>
      Promise.all(releaseFiles.map(async (file) => {
        const { mode, size, ino, mtime } = await Deno.stat(file);
        assertEquals(mode! & 0o777, 0o555);
        assert(size > 1_000_000);
        return { ino, mtime };
      }));
    const cacheBefore = await cacheState();
    assertStringIncludes(
      await dockerPodman("exec", a.name, "claude", "--version"),
      SHIPPED_TEMPLATE.claude.version,
    );

    const inspect = (key: string, field: string) =>
      dockerPodman("container", "inspect", "--format", field, key);
    const originalID = await a.list();
    const startedAt = await inspect(originalID, "{{.State.StartedAt}}");
    const pidFile = join(project, "reattach.pid");
    await dockerPodman(
      "exec",
      "-d",
      originalID,
      "bash",
      "-c",
      'echo $$ > "$1"; exec sleep 600',
      "_",
      pidFile,
    );
    const pid = await waitFor(
      () => Deno.readTextFile(pidFile).catch(() => ""),
      (value) => /^\d+\n$/.test(value),
      5000,
    );
    const stillWorking = async () => {
      assertEquals(await a.list(), originalID);
      assertEquals(await inspect(originalID, "{{.State.Running}}"), "true");
      assertEquals(
        await inspect(originalID, "{{.State.StartedAt}}"),
        startedAt,
      );
      assertEquals(
        await dockerPodman(
          "exec",
          originalID,
          "cat",
          `/proc/${pid.trim()}/comm`,
        ),
        "sleep",
      );
    };
    await stillWorking();
    await left.close();
    await a.app.restart(async () => {
      assertEquals(a.app.process.exitCode, 0);
      await stillWorking();
      // A valid TOML edit must not switch a live profile's network or recipe.
      await Deno.writeTextFile(
        template,
        stringify({ ...SHIPPED_TEMPLATE, name: templateName, network: "host" }),
      );
    });
    left = await connect(a.app.url);
    await stillWorking();
    assertEquals(await cacheState(), cacheBefore);
    await transcript(left, original.id, "dock-test output A");
    await prompt(
      left,
      original.id,
      "after OTK restart",
      "same container answers",
    );
    console.log(
      `Reattached ${originalID}, unchanged StartedAt=${startedAt}; in-container PID ${pid.trim()} survived and the same session answered`,
    );
    const inside = await verifyTerminal(
      a.app.url,
      left,
      original.id,
      project,
      a.name,
    );

    const aID = await a.list();
    assert(aID);
    const leftOffset = left.frames.length;
    await dockerPodman("kill", a.name);
    await waitFor(
      () => left.frames.slice(leftOffset),
      (frames) =>
        frames.some((frame) =>
          frame.t === "harness" && frame.state === "reconnecting"
        ) &&
        frames.some((frame) =>
          frame.t === "harness" && frame.state === "connected"
        ),
      60_000,
    );
    assertEquals(await a.list(), aID);
    assert((await inspect(aID, "{{.State.StartedAt}}")) !== startedAt);
    await waitFor(
      () =>
        left.rpc<TerminalInfo[]>("terminal.list", { sessionID: original.id }),
      (items) =>
        items.find((item) => item.id === inside.id)?.status === "exited",
      15_000,
    );
    await prompt(
      left,
      original.id,
      "dock-test recovery A",
      "dock-test after restart",
    );
    const status = (client: WsClient, wanted: ProgramContainerStatus) =>
      client.wait((frame) =>
        frame.t === "programs" && frame.containerSettings?.status === wanted
      );
    const control = join(dirname(a.privateHome), "otk");
    const registration = join(control, "service.json");
    let registrationBefore = "";
    const currentStartedAt = await inspect(aID, "{{.State.StartedAt}}");
    await left.close();
    await a.app.restart(async () => {
      registrationBefore = await Deno.readTextFile(registration);
      await Deno.writeTextFile(
        registration,
        JSON.stringify({
          ...JSON.parse(registrationBefore),
          password: "wrong",
        }),
      );
    });
    left = new WsClient(a.app.url);
    await left.connect(project);
    await status(left, "needs-recovery");
    assertEquals(await a.list(), aID);
    assertEquals(await inspect(aID, "{{.State.StartedAt}}"), currentStartedAt);
    assertEquals(await inspect(aID, "{{.State.Running}}"), "true");
    await assertRejects(() =>
      left.rpc("programs.container.stop", { program: "other" })
    );
    assertEquals(await inspect(aID, "{{.State.Running}}"), "true");
    await Deno.writeTextFile(registration, registrationBefore);
    await left.rpc("programs.container.start", { program: "other" });
    await status(left, "running");
    assertEquals(await inspect(aID, "{{.State.StartedAt}}"), currentStartedAt);
    await left.rpc("programs.container.stop", { program: "other" });
    await status(left, "stopped");
    assertEquals(await inspect(aID, "{{.State.Running}}"), "false");
    await left.close();
    await a.app.restart();
    left = new WsClient(a.app.url);
    await left.connect(project);
    await status(left, "stopped");
    assertEquals(await inspect(aID, "{{.State.Running}}"), "false");
    await left.rpc("programs.container.start", { program: "other" });
    await status(left, "running");
    assertEquals(await a.list(), aID);
    await transcript(left, original.id, "same container answers");
    await left.rpc("programs.container.stop", { program: "other" });
    await left.close();

    // Real Podman metadata is immutable. Substitute only test-owned entries
    // at the expected name and pin their IDs so each check fails in isolation.
    const launch = join(control, "launch.json");
    const snapshot = await Deno.readTextFile(launch);
    await dockerPodman("rename", aID, `${a.name}-saved`);
    try {
      for (const bad of ["label", "bind"]) {
        let foreign = "";
        try {
          foreign = await dockerPodman(
            "run",
            "-d",
            "--name",
            a.name,
            "--label",
            `otk.instance=${bad === "label" ? "wrong" : "other"}`,
            "--label",
            `otk.data=${dirname(a.privateHome)}`,
            "-v",
            `${bad === "bind" ? project : a.privateHome}:${home}:rw`,
            "--entrypoint",
            "sleep",
            SHIPPED_TEMPLATE.image,
            "600",
          );
          const witness = await inspect(foreign, "{{.State.StartedAt}}");
          await a.app.restart(async () => {
            await Deno.writeTextFile(
              launch,
              JSON.stringify({
                ...JSON.parse(snapshot),
                id: foreign,
                stopped: false,
              }),
            );
          });
          const client = new WsClient(a.app.url);
          await client.connect(project);
          await status(client, "needs-recovery");
          assertEquals(await inspect(a.name, "{{.Id}}"), foreign);
          assertEquals(await inspect(foreign, "{{.State.StartedAt}}"), witness);
          assertEquals(await inspect(foreign, "{{.State.Running}}"), "true");
          await client.close();
          console.log(
            `Wrong ${bad}: Needs recovery; fixture ${foreign} still running, start time unchanged`,
          );
        } finally {
          if (foreign) await dockerPodman("rm", "-f", foreign);
        }
      }
    } finally {
      await Deno.writeTextFile(launch, snapshot);
      await dockerPodman("rename", aID, a.name);
    }
    await set(false);
    assertEquals((await health()).harness.kind, "opencode-v1");
    assertEquals(await a.list(), aID);
    await set(true, "missing-template");
    assertEquals((await health()).harness.kind, "opencode-v1");
    assertStringIncludes(
      a.app.log,
      'Container template "missing-template" not found',
    );
    assertEquals(await Deno.readTextFile(service), sentinel);
    await a.app.stop();
    await assertOwner(a.privateHome, a.uid);
    assertEquals(await a.list(), aID);
  }));

async function verifyTerminal(
  url: string,
  client: WsClient,
  sessionID: string,
  project: string,
  hostname: string,
) {
  const transport = new TerminalSocket({
    base: new URL(url + "/api/"),
    options: {
      socket: (target) =>
        Reflect.construct(WebSocket, [target, { headers: { Origin: url } }]),
    },
  });
  resources().defer("stop Docker terminal transport", () => transport.stop());
  async function shell(container: boolean) {
    const info = await client.rpc<TerminalInfo>("terminal.create", {
      sessionID,
      cols: 80,
      rows: 24,
      ...(container ? { target: "container" } : {}),
    });
    if (container) assertEquals(info.target, "container");
    else assert(info.target !== "container");
    let connected = false;
    let output = "";
    const attachment = transport.attach(sessionID, info.id, {
      reset() {
        output = "";
      },
      resize() {},
      write(bytes) {
        output += new TextDecoder().decode(bytes);
      },
      meta(value) {
        connected = value.connected ?? connected;
      },
    });
    await waitFor(() => connected, Boolean, 10_000);
    const predicate = container ? "test -f" : "test ! -f";
    attachment.input(
      new TextEncoder().encode(
        `${predicate} /run/.containerenv && pwd${
          container ? " && hostname" : ""
        }\r`,
      ),
    );
    await waitFor(
      () => output,
      (text) => {
        const lines = text.replace(
          // deno-lint-ignore no-control-regex -- Remove terminal mode changes before matching a complete output line.
          /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g,
          "",
        ).replaceAll("\r", "").split("\n");
        return lines.includes(project) &&
          (!container || lines.includes(hostname));
      },
      12_000,
    );
    attachment.close();
    return info;
  }
  await shell(false);
  return await shell(true);
}

async function verifyWrapper(name: string, policy: string, original: string) {
  const state = async () => {
    try {
      return new Uint8Array(
        await crypto.subtle.digest("SHA-256", await Deno.readFile(policy)),
      ).toHex();
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
  };
  const processes = async () => {
    const top = await dockerPodman("top", name, "pid", "args");
    return top.split("\n").flatMap((line) => {
      const [pid, path, command, ...args] = line.trim().split(/\s+/);
      if (!path?.endsWith("/opencode") && path !== "opencode") return [];
      return command === "serve" ? [{ pid: Number(pid), args }] : [];
    });
  };
  const initial = await processes();
  assertEquals(initial.length, 1, "Expected one foreground opencode serve");
  const [{ pid: foreground, args }] = initial;
  assert(foreground > 0 && args.includes("--port"));
  try {
    for (
      const fixture of [
        original,
        '{"remote":false}',
        '{"disabled":true}',
        undefined,
      ]
    ) {
      if (fixture === undefined) await Deno.remove(policy);
      else await Deno.writeTextFile(policy, fixture);
      const before = await state();
      assertStringIncludes(
        await dockerPodman("exec", name, "opencode", "auth", "list"),
        "authenticated integrations",
      );
      const info = JSON.parse(
        await dockerPodman("exec", name, "opencode", "api", "get", "/api/info"),
      );
      assertEquals(info.pid, foreground);
      const tui = await new Deno.Command("python3", {
        args: [
          new URL("./wrapper-tui.py", import.meta.url).pathname,
          name,
          args[args.indexOf("--port") + 1],
        ],
      }).output();
      assert(tui.success, new TextDecoder().decode(tui.stderr));
      assertEquals(await processes(), initial);
      assertEquals(await state(), before);
    }
  } finally {
    await Deno.writeTextFile(policy, original);
  }
}

Deno.test("OTK exits cleanly when its container is removed before shutdown", () =>
  withResources("Externally removed Docker sidecar", async () => {
    const workspaces = join(Deno.env.get("HOME")!, "Projects");
    await Deno.mkdir(workspaces, { recursive: true });
    const project = await Deno.makeTempDir({
      dir: workspaces,
      prefix: "otk-docker-",
    });
    resources().defer(
      "remove fixture project",
      () => Deno.remove(project, { recursive: true }),
    );
    const a = await dockerSidecar(new FakeLlm(), project);
    const control = join(dirname(a.privateHome), "otk");
    for (const file of ["service.json", "env"]) {
      assert((await Deno.stat(join(control, file))).isFile);
    }
    const id = await a.list();
    assert(/^[0-9a-f]{64}$/.test(id), `Expected one container ID, got ${id}`);
    await dockerPodman("rm", "-f", id);
    // Stop immediately, even if the watcher has already launched a replacement.
    const current = await a.list();
    await a.app.stop();
    assert(current !== id, "The original container was not removed");
    assertEquals(a.app.process.exitCode, 0, a.app.log);
    assertEquals(await a.list(), "");
    await assertRejects(
      () => Deno.stat(join(control, "active-service.json")),
      Deno.errors.NotFound,
    );
  }));
