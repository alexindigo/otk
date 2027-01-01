// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join, relative } from "@std/path";
import type { Harness, HarnessSink } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
import { bounded } from "../../../tests/support/resources.ts";
import {
  createDockerProfile,
  dockerConfig,
  dockerConfigForProfile,
  loadDockerProfile,
  templateOf,
} from "../config.ts";
import {
  type ContainerTemplate,
  isInjected,
  templateKind,
  validateContainerTemplate,
} from "../template.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";
import { createDockerHarness, createDockerPlace } from "../harness.ts";
import {
  DockerInstance,
  dockerPaths,
  observedContainerExit,
} from "../instance.ts";
import { launchSshProgram } from "../signing.ts";
import { launchAdbProgram, launchTargetsProgram } from "../targets.ts";
import type { PodmanRunner } from "../podman.ts";
import { launchFingerprint, loadSnapshot, saveSnapshot } from "../snapshot.ts";

const newID = "a".repeat(64);
const oldID = "b".repeat(64);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const failed = (stderr = "", code = 125) => ({ code, stdout: "", stderr });
const info = (version: string = SHIPPED_TEMPLATE.opencode.version, pid = 1) =>
  Response.json({ version, pid });
const sink = {} as HarnessSink;
const binaries = { opencode: "/verified/opencode", claude: "/verified/claude" };
const nativeBinary = "/usr/local/lib/otk/opencode";
const cliBinary = "/usr/local/bin/opencode";
const secondaryBinary = "/usr/local/bin/claude";
const releases = () => Promise.resolve(binaries);
const published = (port = 41414) => ok(`127.0.0.1:${port}`);

Deno.test("a completed wait retires the previous start of an externally restarted container", function waitWitness() {
  const running = { State: { Status: "running", Running: true } };
  assertEquals(observedContainerExit(running, ok("137\n")), true);
  assertEquals(observedContainerExit(running, ok("")), false);
  assertEquals(
    observedContainerExit(running, { ...failed(), stdout: "137" }),
    false,
  );
  assertEquals(observedContainerExit(undefined, ok("137\n")), true);
  const stopped = { State: { Status: "exited", Running: false } };
  assertEquals(observedContainerExit(stopped, failed()), true);
});

Deno.test("docker detaches and reattaches without another run", () =>
  withFixture(async ({ config, paths }) => {
    const calls: string[] = [];
    let launched = false;
    let labels: Record<string, string> = {};
    let env: string[] = [];
    const ports = {
      releases,
      fetcher: () => Promise.resolve(info()),
      runner: (async (args) => {
        calls.push(args[0]);
        if (args[0] === "port") return published();
        if (args[1] === "exists") return launched ? ok() : failed("", 1);
        if (args[1] === "inspect") {
          return ok(JSON.stringify([{
            Id: newID,
            Config: { Labels: labels, Env: env },
            State: {
              Status: "running",
              Running: true,
              StartedAt: "2026-12-11T19:00:00Z",
            },
            Mounts: [{
              Type: "bind",
              Source: paths.home,
              Destination: config.home,
              RW: true,
            }],
          }]));
        }
        if (args[0] === "run") {
          assert(!args.includes("--rm"));
          launched = true;
          labels = Object.fromEntries(
            args.flatMap((arg, i) =>
              arg === "--label" ? [args[i + 1].split("=")] : []
            ),
          );
          env = (await Deno.readTextFile(paths.env)).trim().split("\n");
          return ok(newID);
        }
        throw new Error(`Unexpected Podman call: ${args[0]}`);
      }) satisfies PodmanRunner,
    };
    const signal = new AbortController().signal;
    const first = new DockerInstance(config, ports);
    await first.start(signal);
    const before = await Deno.readTextFile(paths.serviceFile);
    await first.stop();
    const second = new DockerInstance(config, ports);
    await second.start(signal);
    assert(second.running);
    assertEquals(await Deno.readTextFile(paths.serviceFile), before);
    assertEquals(calls, [
      "container",
      "run",
      "port",
      "container",
      "container",
      "port",
    ]);
    await second.stop();
  }));

Deno.test("a bundled launch skips release binds and reattaches to an injected profile", () =>
  withFixture(async ({ root, config, env }) => {
    const profile = await createDockerProfile(
      templateOf(config),
      { kind: "program", id: "fixture" },
      1,
      root,
      env,
      () => Promise.resolve(failed("", 1)),
      () => "b".repeat(20),
    );
    const profileConfig = dockerConfigForProfile(profile, env);
    const paths = dockerPaths(profileConfig);
    const { name, label, image, network, mounts, shared, readonly } = config;
    const template = validateContainerTemplate({
      name,
      label,
      image,
      network,
      mounts,
      shared,
      readonly,
      kind: "bundled",
    }, name);
    const bundled = dockerConfigForProfile(profile, env, template);
    const fake = fakeContainer(profileConfig);
    let localImage = "original";
    const runner: PodmanRunner = (args, options) => {
      if (args[2] === "--format") {
        return Promise.resolve(
          ok(args[0] === "image" ? localImage : "original"),
        );
      }
      return fake.runner(args, options);
    };
    const reportedVersion = "2.17.3";
    const ports = {
      runner,
      fetcher: () => Promise.resolve(info(reportedVersion)),
      releases() {
        throw new Error("Bundled launch must not resolve host releases");
      },
    };
    const first = new DockerInstance(profileConfig, {
      ...ports,
      initialConfig: () => Promise.resolve(bundled),
    });
    try {
      await first.start(new AbortController().signal);
      assertEquals(first.loginCommands.length, 1);
      const run = fake.calls.find(([verb]) => verb === "run");
      assert(run);
      assertEquals(run[run.indexOf("--entrypoint") + 1], nativeBinary);
      assertEquals(
        run.flatMap((arg, index) => arg === "-v" ? [run[index + 1]] : []),
        [
          `${paths.home}:${config.home}:rw`,
          ...shared.map((path) => `${path}:${path}:rw`),
          ...readonly.map((path) => `${path}:${path}:ro`),
          ...mounts.map((path) => `${path}:${path}:rw`),
          `${paths.cli}:${cliBinary}:ro`,
        ],
      );
      assertEquals(await first.templateUpdate([{ name, template }]), undefined);
      localImage = "rebuilt";
      const update = await first.templateUpdate([{ name, template }]);
      assert(update && "changes" in update);
      assertEquals(update.changes, ["Image updated"]);
    } finally {
      await first.stop();
    }

    const onDisk = await loadDockerProfile(profile.key, root, env);
    assertEquals(templateKind(onDisk.templateSnapshot), "injected");
    const snapshot = await loadSnapshot(profileConfig);
    assert(snapshot);
    assertEquals(templateKind(snapshot.config), "bundled");
    const registration = await Deno.readTextFile(paths.serviceFile);
    assertEquals(JSON.parse(registration).version, reportedVersion);

    const reattached = createDockerHarness({
      ...ports,
      config: dockerConfigForProfile(onDisk, env),
      statePath: root,
      attachOnly: true,
      makeInner: () => inner({ version: "" }),
    });
    try {
      await reattached.core.start(sink);
      assertEquals(reattached.core.version, reportedVersion);
      assertEquals(
        await Deno.readTextFile(paths.activeServiceFile),
        registration,
      );
      assertEquals(fake.calls.filter(([verb]) => verb === "run").length, 1);
    } finally {
      await reattached.core.stop();
    }
  }));

Deno.test("bundled launch names the required binary when Podman cannot execute it", () =>
  withFixture(async ({ config, env }) => {
    const { name, label, image, network, mounts } = config;
    const template = validateContainerTemplate({
      name,
      label,
      image,
      network,
      mounts,
    }, name);
    const bundled = await dockerConfig(template, config.instance, env);
    const instance = new DockerInstance(bundled, {
      runner: (args) =>
        Promise.resolve(args[0] === "run" ? failed("", 127) : failed("", 1)),
    });
    await assertRejects(
      () => instance.start(new AbortController().signal),
      Error,
      `Bundled image must provide executable ${nativeBinary}`,
    );
  }));

Deno.test("docker restores signing before registering a live named container", () =>
  withFixture(async ({ config, paths }) => {
    const { runner, calls } = fakeContainer(config);
    const signal = new AbortController().signal;
    const wrapper = "#!/bin/sh\nexit 0\n";
    const wrapperPath = join(paths.home, ".local/bin/git-ssh-sign");
    const directory = join(paths.home, ".local/share/otk-signing");
    const leases: string[] = [];
    const ports = {
      releases,
      runner,
      choosePort: () => 41414,
      signing: {
        wrapper,
        async open(
          { home, mounts }: { home: string; mounts: readonly string[] },
        ) {
          assertEquals(home, paths.home);
          assertEquals(mounts, [
            ...config.mounts,
            ...config.shared,
            ...config.readonly,
          ]);
          await Deno.mkdir(directory, { recursive: true });
          await Deno.mkdir(join(home, ".local/bin"), { recursive: true });
          await Deno.writeTextFile(wrapperPath, wrapper, { mode: 0o700 });
          leases.push("open");
          return {
            close() {
              leases.push("close");
              return Promise.resolve();
            },
          };
        },
      },
    };
    function assertSigningFiles() {
      assertEquals(Deno.readTextFileSync(wrapperPath), wrapper);
      assert(Deno.statSync(directory).isDirectory);
    }

    const first = new DockerInstance(config, {
      ...ports,
      fetcher: () => Promise.resolve(info()),
    });
    try {
      await first.start(signal);
      assert(first.running);
      assertEquals(leases, ["open"]);
      assertSigningFiles();
    } finally {
      await first.stop();
    }
    assertEquals(leases, ["open", "close"]);
    assertSigningFiles();

    // Simulate missing private-home signing artifacts while Podman stays live.
    await Deno.remove(wrapperPath);
    await Deno.remove(directory);
    let probes = 0;
    const second = new DockerInstance(config, {
      ...ports,
      fetcher: (input) => {
        assertEquals(input, "http://127.0.0.1:41414/api/info");
        assertEquals(leases, ["open", "close", "open"]);
        assertSigningFiles();
        ++probes;
        return Promise.resolve(info());
      },
    });
    try {
      await second.start(signal);
      assert(second.running);
      assertEquals(probes, 1);
      assertEquals(calls.filter(([verb]) => verb === "run").length, 1);
    } finally {
      await second.stop();
    }
    assertEquals(leases, ["open", "close", "open", "close"]);
    assertSigningFiles();
  }));

Deno.test("docker mounts /usr/local/bin/otk-target on launch and attaches target broker live on reattach", () =>
  withFixture(async ({ config, paths }) => {
    const { runner, calls } = fakeContainer(config);
    const signal = new AbortController().signal;
    const wrapper = "#!/usr/bin/env python3\n# otk-target-cli-v1\n";
    const leases: string[] = [];
    const ports = {
      releases,
      runner,
      choosePort: () => 41415,
      fetcher: () => Promise.resolve(info()),
      targets: {
        wrapper,
        adbWrapper: "#!/bin/sh\n# OTK ADB shim\n",
        open({ home }: { home: string }) {
          assertEquals(home, paths.home);
          leases.push("open");
          return Promise.resolve({
            close() {
              leases.push("close");
              return Promise.resolve();
            },
          });
        },
      },
    };
    const first = new DockerInstance(config, ports);
    try {
      await first.start(signal);
      assert(first.running);
      const runCall = calls.find(([verb]) => verb === "run");
      assert(
        runCall?.includes(
          `${join(paths.control, "otk-target")}:${launchTargetsProgram}:ro`,
        ),
      );
      assertEquals(leases, ["open"]);
      assert(
        runCall?.includes(
          `${join(paths.control, "otk-adb")}:${launchAdbProgram}:ro`,
        ),
      );
    } finally {
      await first.stop();
    }
    assertEquals(leases, ["open", "close"]);

    const second = new DockerInstance(config, ports);
    try {
      await second.start(signal, false, true);
      assert(second.running);
      assertEquals(leases, ["open", "close", "open"]);
      assertEquals(calls.filter(([verb]) => verb === "run").length, 1);
    } finally {
      await second.stop();
    }
    assertEquals(leases, ["open", "close", "open", "close"]);
  }));

Deno.test("docker reattaches to pre-ADB containers without relaunch or wrapper version change", () =>
  withFixture(async ({ config }) => {
    const { runner, calls } = fakeContainer(config);
    const ports = {
      releases,
      runner,
      choosePort: () => 41418,
      fetcher: () => Promise.resolve(info()),
    };
    const open = () => Promise.resolve({ close: () => Promise.resolve() });
    const before = new DockerInstance(config, {
      ...ports,
      targets: { wrapper: "#!/bin/sh\n", open },
    });
    const signal = new AbortController().signal;
    await before.start(signal);
    await before.stop();
    const after = new DockerInstance(config, {
      ...ports,
      targets: { wrapper: "#!/bin/sh\n", adbWrapper: "#!/bin/sh\n", open },
    });
    try {
      await after.start(signal, false, true);
      assert(after.running);
      assertEquals(calls.filter(([verb]) => verb === "run").length, 1);
    } finally {
      await after.stop();
    }
  }));

Deno.test("docker mounts /usr/local/bin/ssh on launch and reattaches cleanly to containers with or without sshWrapper", () =>
  withFixture(async ({ config, paths }) => {
    const { runner, calls } = fakeContainer(config);
    const signal = new AbortController().signal;
    const wrapper = "#!/bin/sh\nexit 0\n";
    const sshWrapper = "#!/bin/sh\n# OTK-managed container SSH broker shim\n";
    const leases: string[] = [];
    const open = ({ home }: { home: string }) => {
      assertEquals(home, paths.home);
      leases.push("open");
      return Promise.resolve({
        close() {
          leases.push("close");
          return Promise.resolve();
        },
      });
    };
    const basePorts = {
      releases,
      runner,
      choosePort: () => 41416,
      fetcher: () => Promise.resolve(info()),
    };

    // Launch with sshWrapper -> bind-mounts paths.control/otk-ssh to /usr/local/bin/ssh:ro.
    const first = new DockerInstance(config, {
      ...basePorts,
      signing: { wrapper, sshWrapper, open },
    });
    try {
      await first.start(signal);
      assert(first.running);
      const runCall = calls.find(([verb]) => verb === "run");
      const hostSshPath = join(paths.control, "otk-ssh");
      assertEquals(Deno.readTextFileSync(hostSshPath), sshWrapper);
      assert(
        runCall?.includes(`${hostSshPath}:${launchSshProgram}:ro`),
      );
      assertEquals(leases, ["open"]);
    } finally {
      await first.stop();
    }
    assertEquals(leases, ["open", "close"]);

    // Reattach with sshWrapper succeeds cleanly without relaunch.
    const second = new DockerInstance(config, {
      ...basePorts,
      signing: { wrapper, sshWrapper, open },
    });
    try {
      await second.start(signal, false, true);
      assert(second.running);
      assertEquals(leases, ["open", "close", "open"]);
      assertEquals(calls.filter(([verb]) => verb === "run").length, 1);
    } finally {
      await second.stop();
    }
    assertEquals(leases, ["open", "close", "open", "close"]);
  }));

Deno.test("docker reattaches cleanly to an existing running container launched before sshWrapper existed", () =>
  withFixture(async ({ config, paths }) => {
    const { runner, calls } = fakeContainer(config);
    const signal = new AbortController().signal;
    const wrapper = "#!/bin/sh\nexit 0\n";
    const sshWrapper = "#!/bin/sh\n# OTK-managed container SSH broker shim\n";
    const open = () => Promise.resolve({ close: () => Promise.resolve() });
    const basePorts = {
      releases,
      runner,
      choosePort: () => 41417,
      fetcher: () => Promise.resolve(info()),
    };

    // Initial launch WITHOUT sshWrapper (existing pre-upgrade container).
    const before = new DockerInstance(config, {
      ...basePorts,
      signing: { wrapper, wrapperVersion: 2, open },
    });
    try {
      await before.start(signal);
      assert(before.running);
      const runCall = calls.find(([verb]) => verb === "run");
      assertEquals(
        runCall?.includes(
          `${join(paths.control, "otk-ssh")}:${launchSshProgram}:ro`,
        ),
        false,
      );
    } finally {
      await before.stop();
    }

    // Reattach AFTER upgrade with sshWrapper present -> no recovery failure, no relaunch.
    const after = new DockerInstance(config, {
      ...basePorts,
      signing: { wrapper, sshWrapper, wrapperVersion: 2, open },
    });
    try {
      await after.start(signal, false, true);
      assert(after.running);
      assertEquals(calls.filter(([verb]) => verb === "run").length, 1);
    } finally {
      await after.stop();
    }
  }));

Deno.test("legacy Other reattaches to its original single-port launch without Podman relaunch", () =>
  withFixture(async ({ resolve }) => {
    const config = await resolve({}, "other");
    assert(isInjected(config));
    const paths = dockerPaths(config);
    const snapshot = {
      config,
      id: oldID,
      port: 41414,
      password: "b".repeat(64),
      stopped: false,
    };
    const url = "http://127.0.0.1:41414";
    await Deno.mkdir(paths.home, { recursive: true });
    await Deno.mkdir(paths.control, { recursive: true });
    await saveSnapshot(snapshot);
    await Deno.writeTextFile(
      paths.serviceFile,
      JSON.stringify({
        id: crypto.randomUUID(),
        url,
        version: config.opencode.version,
        password: snapshot.password,
        pid: 1,
      }),
      { mode: 0o600 },
    );
    const instance = new DockerInstance(config, {
      fetcher: (input) => {
        assertEquals(input, `${url}/api/info`);
        return Promise.resolve(info());
      },
      runner: async (args) => {
        assertEquals(args[0], "container");
        assertEquals(args[2], "otk-oc-other");
        if (args[1] === "exists") return ok();
        assertEquals(args[1], "inspect");
        return ok(JSON.stringify([{
          Id: oldID,
          Config: {
            Labels: {
              "otk.instance": "other",
              "otk.data": config.data,
              "otk.launch": await launchFingerprint(snapshot),
            },
            Env: [
              `OPENCODE_PASSWORD=${snapshot.password}`,
              `OTK_OPENCODE_SERVER=${url}`,
            ],
          },
          State: {
            Status: "running",
            Running: true,
            StartedAt: "2026-12-11T19:00:00Z",
          },
          Mounts: [{
            Type: "bind",
            Source: paths.home,
            Destination: config.home,
            RW: true,
          }],
        }]));
      },
    });
    await instance.start(new AbortController().signal);
    assert(instance.running);
    assertEquals((await Deno.stat(paths.activeServiceFile)).isFile, true);
    await instance.stop();
  }));

Deno.test("docker will not launch a second writer when the recorded ID was renamed", () =>
  withFixture(async ({ config }) => {
    const { runner, calls } = fakeContainer(config);
    const signal = new AbortController().signal;
    const opts = { releases, runner, fetcher: () => Promise.resolve(info()) };
    const first = new DockerInstance(config, opts);
    await first.start(signal);
    await first.stop();
    const second = new DockerInstance(config, {
      ...opts,
      runner: (args, options) =>
        args[1] === "exists" && args[2] === "otk-oc-work"
          ? Promise.resolve(failed("", 1))
          : runner(args, options),
    });
    await assertRejects(() => second.start(signal), Error, "different name");
    assertEquals(
      calls.filter((args) => args[0] !== "container").map((args) => args[0]),
      ["run", "port"],
    );
    assertEquals(calls.at(-1), ["container", "exists", newID]);
  }));

Deno.test("docker login hint augments only structured provider-auth prompt rejection", () =>
  withFixture(async ({ root, config }) => {
    let failure: OperationFailure;
    const backend = inner();
    const harness = createDockerHarness({
      config,
      releases,
      statePath: root,
      fetcher: () => Promise.resolve(info()),
      makeInner: () => ({
        ...backend,
        capabilities: {
          prompt: {
            prompt: () => Promise.reject(failure),
            abort: () => Promise.resolve(),
          },
        },
      }),
      runner: (args, opts) => {
        if (args[0] === "container") return Promise.resolve(failed("", 1));
        if (args[0] === "run") return Promise.resolve(ok(newID));
        if (args[0] === "port") return Promise.resolve(published());
        if (args[0] === "wait") return whenAborted(opts?.signal);
        return Promise.resolve(ok());
      },
    });
    const prompt = () =>
      harness.capabilities.prompt!.prompt({
        sessionID: "x",
        parts: [],
        mode: "normal",
      });
    await harness.core.start(sink);
    try {
      const shape = { detail: { kind: "ProviderAuthError" } };
      failure = new OperationFailure("rejected", "native.rejected", shape, {
        reason: "Connect provider",
        status: 403,
      });
      const hinted = await assertRejects(prompt, OperationFailure);
      assertEquals(hinted.diagnosticID, failure.diagnosticID);
      assertEquals(hinted.cause, shape);
      assertEquals(hinted.facts?.status, 403);
      assertEquals(
        hinted.facts?.reason,
        "Connect provider\nLog in: podman exec -it otk-oc-work opencode auth login; podman exec -it otk-oc-work claude auth login --claudeai",
      );
      failure = new OperationFailure(
        "rejected",
        "native.rejected",
        undefined,
        { reason: "Connect provider", status: 403 },
        undefined,
        true,
      );
      const hostedHint = await assertRejects(prompt, OperationFailure);
      assertEquals(hostedHint.diagnosticID, failure.diagnosticID);
      assertEquals(hostedHint.cause, undefined);
      assertEquals(hostedHint.facts, hinted.facts);
      failure = new OperationFailure("rejected", "native.rejected", {
        detail: { kind: "UnauthorizedError" },
      }, { reason: "ProviderAuthError" });
      assertEquals(await assertRejects(prompt, OperationFailure), failure);
      failure = new OperationFailure("unknown", "native.unknown", shape);
      assertEquals(await assertRejects(prompt, OperationFailure), failure);
    } finally {
      await harness.core.stop();
    }
  }));

async function withFixture(
  run: (value: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  try {
    await run(await fixture(root));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function fixture(root: string) {
  const env = { HOME: root, XDG_DATA_HOME: join(root, "xdg-data") };
  const settings: ContainerTemplate = {
    ...SHIPPED_TEMPLATE,
    name: "fixture",
    image: "localhost/custom",
    mounts: ["~/project"],
    readonly: ["~/assets"],
    opencode_config: "~/.config/opencode/overlay.json",
    env: ["KEY=dont-log-this"],
  };
  await Deno.mkdir(join(root, "project"));
  await Deno.mkdir(join(root, "assets"));
  await Deno.mkdir(join(root, ".config/opencode"), { recursive: true });
  await Deno.writeTextFile(
    join(root, ".config/opencode/AGENTS.md"),
    "shared docs",
  );
  await Deno.writeTextFile(join(root, ".config/opencode/overlay.json"), "{}");
  const resolve = async (overrides = {}, instance = "work") =>
    await dockerConfig(
      validateContainerTemplate({ ...settings, ...overrides }, "fixture"),
      instance,
      env,
    );
  const config = await resolve();
  return { root, config, env, resolve, paths: dockerPaths(config) };
}

const whenAborted = (signal?: AbortSignal) =>
  new Promise<ReturnType<typeof ok>>((resolve) => {
    if (signal?.aborted) resolve(ok());
    else signal?.addEventListener("abort", () => resolve(ok()), { once: true });
  });

function inner(core: Partial<Harness["core"]> = {}): Harness {
  return {
    capabilities: {},
    storage() {},
    core: {
      kind: "stock",
      version: SHIPPED_TEMPLATE.opencode.version,
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      ...core,
    } as Harness["core"],
  };
}

Deno.test("docker config validation and XDG paths", () =>
  withFixture(async ({ root, config, resolve }) => {
    assertEquals(config.data, join(root, "xdg-data/otk/instances/work"));
    assertEquals(config.label, SHIPPED_TEMPLATE.label);
    assertEquals(config.mounts, [join(root, "project")]);
    assertEquals(config.releases, join(root, "xdg-data/otk/releases"));
    assertEquals(
      dockerPaths(config).db,
      join(config.data, "home/.local/share/opencode/opencode.db"),
    );
    for (const id of ["", "UPPER", "a".repeat(25)]) {
      await assertRejects(() => resolve({}, id), Error, "instance:");
    }
    const invalid = [
      { network: "bridge" },
      { mounts: [] },
      { mounts: ["~/missing"] },
      { mounts: ["~/../outside"] },
      { mounts: [`${root}/../outside`] },
      { mounts: ["relative"] },
      { mounts: ["~/.config/opencode/overlay.json"] },
      { readonly: ["~/missing"] },
      { readonly: ["~/.config/opencode"] },
      { shared: ["~/xdg-data"] },
      { opencode_config: "~/missing" },
      { env: ["MISSING_EQUALS"] },
      { env: ["HOME=/wrong"] },
      { env: ["KEY=multiline\nVALUE=2"] },
      { env: ["KEY=a", "KEY=b"] },
      { image: "--privileged" },
    ];
    for (const value of invalid) {
      await assertRejects(() => resolve(value), Error, Object.keys(value)[0]);
    }
  }));

Deno.test("docker prepares the complete private home directory set before Podman runs", () =>
  withFixture(async ({ root, resolve, paths }) => {
    const destinations = [
      ".local/state/opencode-v2/overlays",
      ".local/share/opencode-v2-plugins/extensions",
    ];
    for (const dest of destinations) {
      await Deno.mkdir(join(root, dest), { recursive: true });
    }
    await Deno.writeTextFile(join(root, destinations[0], "overlay.json"), "{}");
    // Outside HOME (a sibling of this fixture's HOME), so no private mkdir.
    const outside = await Deno.makeTempDir();
    try {
      const config = await resolve({
        shared: ["~/.config/opencode", ...destinations.map((p) => `~/${p}`)],
        readonly: ["~/assets", outside],
        opencode_config: `~/${destinations[0]}/overlay.json`,
      });
      const harness = createDockerHarness({
        config,
        releases,
        statePath: root,
        fetcher: () => Promise.resolve(info()),
        makeInner: () => inner(),
        runner: async (args, opts) => {
          if (args[0] === "container") return failed("", 1);
          if (args[0] === "port") return published();
          if (args[0] === "wait") return await whenAborted(opts?.signal);
          if (args[0] !== "run") return ok();
          const dirs: string[] = [];
          async function collect(parent: string) {
            for await (const child of Deno.readDir(parent)) {
              const path = join(parent, child.name);
              assert(child.isDirectory, path);
              dirs.push(relative(paths.home, path));
              await collect(path);
            }
          }
          await collect(paths.home);
          assertEquals(dirs.sort(), [
            ".cache",
            ".cache/opencode",
            ".cache/opencode/tmp",
            ".config",
            ".config/opencode",
            ".local",
            ".local/share",
            ".local/share/opencode",
            ".local/share/opencode-v2-plugins",
            ".local/share/opencode-v2-plugins/extensions",
            ".local/state",
            ".local/state/opencode",
            ".local/state/opencode-v2",
            ".local/state/opencode-v2/overlays",
            "assets",
            "project",
          ]);
          return ok(newID);
        },
      });
      try {
        await harness.core.start(sink);
      } finally {
        await harness.core.stop();
      }
    } finally {
      await Deno.remove(outside);
    }
  }));

Deno.test("docker prepares a file destination and mounts it read-only", () =>
  withFixture(async ({ root, resolve, paths }) => {
    const input = join(root, "assets", "notes.txt");
    await Deno.writeTextFile(input, "original notes");
    const config = await resolve({ readonly: [input] });
    let observed = false;
    const harness = createDockerHarness({
      config,
      releases,
      statePath: root,
      fetcher: () => Promise.resolve(info()),
      makeInner: () => inner(),
      runner: async (args, opts) => {
        if (args[0] === "container") return failed("", 1);
        if (args[0] === "port") return published();
        if (args[0] === "wait") return await whenAborted(opts?.signal);
        if (args[0] !== "run") return ok();
        assert(args.includes(`${input}:${input}:ro`));
        assert((await Deno.lstat(join(paths.home, "assets/notes.txt"))).isFile);
        assertEquals(await Deno.readTextFile(input), "original notes");
        observed = true;
        return ok(newID);
      },
    });
    try {
      await harness.core.start(sink);
      assert(observed);
    } finally {
      await harness.core.stop();
    }
  }));

Deno.test("docker refuses private home symlinks before launching a container", () =>
  withFixture(async ({ root, config, paths }) => {
    const outside = join(root, "outside");
    await Deno.mkdir(outside);
    await Deno.mkdir(paths.home, { recursive: true });
    await Deno.symlink(outside, join(paths.home, ".local"));
    const harness = createDockerHarness({
      config,
      releases,
      statePath: root,
      makeInner: () => inner(),
      runner: (args) => {
        assertEquals(args, ["container", "exists", "otk-oc-work"]);
        return Promise.resolve(failed("", 1));
      },
    });
    await assertRejects(
      () => harness.core.start(sink),
      Error,
      "Docker private home path is not a real directory",
    );
    for await (const entry of Deno.readDir(outside)) {
      throw new Error(
        `unexpected directory outside private home: ${entry.name}`,
      );
    }
  }));

for (const network of ["host", "pasta"] as const) {
  Deno.test(`docker ${network} argv and registration/inner lifecycle ordering`, () =>
    withFixture(async ({ root, resolve, paths }) => {
      const config = await resolve({ network });
      const trace: string[] = [];
      const logs: string[] = [];
      const runner: PodmanRunner = async (args, opts) => {
        trace.push(args[0]);
        switch (args[0]) {
          case "container":
            return failed("", 1);
          case "port":
            assertEquals(args, ["port", newID, "4096/tcp"]);
            return ok("127.0.0.1:41414");
          case "run": {
            const env = await Deno.readTextFile(paths.env);
            assertStringIncludes(env, `HOME=${root}\n`);
            assertStringIncludes(
              env,
              `OPENCODE_DB=${root}/.local/share/opencode/opencode.db\n`,
            );
            assertStringIncludes(
              env,
              `OPENCODE_CONFIG=${root}/.config/opencode/overlay.json\n`,
            );
            assertStringIncludes(env, "KEY=dont-log-this\n");
            assertStringIncludes(
              env,
              `OTK_OPENCODE_SERVER=http://127.0.0.1:${
                network === "pasta" ? 4096 : 41414
              }\n`,
            );
            assertStringIncludes(
              await Deno.readTextFile(paths.cli),
              `exec ${nativeBinary} --server "$OTK_OPENCODE_SERVER" "$@"`,
            );
            assertEquals((await Deno.stat(paths.cli)).mode! & 0o777, 0o700);
            assertEquals((await Deno.stat(paths.env)).mode! & 0o777, 0o600);
            assertEquals((await Deno.stat(paths.control)).mode! & 0o777, 0o700);
            const zip = args.indexOf("--cidfile") + 1;
            assertStringIncludes(args[zip], `${paths.control}/run-`);
            const launchLabel = args.find((arg) =>
              /^otk\.launch=[0-9a-f]{64}$/.test(arg)
            );
            assert(launchLabel);
            assertEquals(args, [
              "run",
              "-d",
              "--init",
              "--name",
              "otk-oc-work",
              "--hostname",
              "otk-oc-work",
              "--label",
              "otk.instance=work",
              "--label",
              `otk.data=${config.data}`,
              "--label",
              launchLabel,
              "--userns=keep-id",
              "--pids-limit",
              "16384",
              network === "pasta"
                ? "--network=pasta:-a,10.0.2.15,-n,24,-g,10.0.2.2"
                : "--network=host",
              "--env-file",
              paths.env,
              "--cidfile",
              args[zip],
              "--workdir",
              `${root}/project`,
              ...(network === "pasta" ? ["-p", "127.0.0.1::4096"] : []),
              "-v",
              `${paths.home}:${root}:rw`,
              "-v",
              `${root}/.config/opencode:${root}/.config/opencode:rw`,
              "-v",
              `${root}/assets:${root}/assets:ro`,
              "-v",
              `${root}/project:${root}/project:rw`,
              "-v",
              `${binaries.opencode}:${nativeBinary}:ro`,
              "-v",
              `${paths.cli}:${cliBinary}:ro`,
              "-v",
              `${binaries.claude}:${secondaryBinary}:ro`,
              "--entrypoint",
              nativeBinary,
              config.image,
              "serve",
              "--hostname",
              network === "host" ? "127.0.0.1" : "0.0.0.0",
              "--port",
              network === "pasta" ? "4096" : "41414",
            ]);
            return ok(newID);
          }
          case "wait":
            return await whenAborted(opts?.signal);
          case "stop":
            assertEquals(args, ["stop", "-t", "10", "--ignore", newID]);
            assert((await Deno.stat(paths.serviceFile)).isFile);
            return ok();
          default:
            throw new Error(`unexpected ${args[0]}`);
        }
      };
      let password = "";
      const stock = inner({
        start: async (received) => {
          assertEquals(received, sink);
          trace.push("inner.start");
          const record = JSON.parse(await Deno.readTextFile(paths.serviceFile));
          assertEquals(record.url, "http://127.0.0.1:41414");
          assertEquals(record.version, SHIPPED_TEMPLATE.opencode.version);
          assertEquals(record.pid, 1);
          assertEquals(record.password, password);
          assert(record.id.length > 20);
          assertEquals(
            (await Deno.stat(paths.serviceFile)).mode! & 0o777,
            0o600,
          );
        },
        stop: () => {
          trace.push("inner.stop");
          return Promise.resolve();
        },
      });
      const harness = createDockerHarness({
        config,
        releases: () => {
          trace.push("releases");
          return releases();
        },
        statePath: root,
        runner,
        makeInner: (value) => {
          assertEquals(value, {
            serviceFile: paths.activeServiceFile,
            db: paths.db,
            statePath: root,
          });
          return stock;
        },
        choosePort: () => 41414,
        fetcher: (input, init) => {
          trace.push("ready");
          assertEquals(input, "http://127.0.0.1:41414/api/info");
          password = atob(
            new Headers(init?.headers).get("authorization")!.slice(6),
          ).slice(9);
          assert(/^[a-f0-9]{64}$/.test(password));
          return Promise.resolve(info());
        },
        log: (_level, message) => logs.push(message),
      });
      const { containerTerminal, callbacks, ...delegated } =
        harness.capabilities;
      assertEquals(delegated, stock.capabilities);
      assert(callbacks);
      assertEquals(containerTerminal!.status().available, false);
      await harness.core.start(sink);
      assertEquals(containerTerminal!.status(), { available: true });
      assertEquals(
        containerTerminal!.launch("/Some Project", "xterm-256color"),
        {
          argv: [
            "podman",
            "exec",
            "-it",
            "-w",
            "/Some Project",
            "-e",
            "TERM=xterm-256color",
            "otk-oc-work",
            "bash",
            "-l",
          ],
        },
      );
      await harness.core.stop();
      assertEquals(containerTerminal!.status().available, false);
      await harness.core.stop();
      assertEquals(trace, [
        "container",
        "releases",
        "run",
        ...(network === "pasta" ? ["port"] : []),
        "ready",
        "inner.start",
        "wait",
        "inner.stop",
      ]);
      assertStringIncludes(
        logs.join("\n"),
        "podman exec -it otk-oc-work opencode auth login;",
      );
      assertStringIncludes(
        logs.join("\n"),
        "Attach: podman exec -it otk-oc-work opencode",
      );
      assertStringIncludes(
        logs.join("\n"),
        "podman exec -it otk-oc-work claude auth login --claudeai",
      );
      assert(
        !logs.some((line) =>
          line.includes(password) || line.includes("dont-log-this")
        ),
      );
      await assertRejects(
        () => Deno.stat(paths.activeServiceFile),
        Deno.errors.NotFound,
      );
      for (const path of [paths.serviceFile, paths.env, paths.cli]) {
        assert((await Deno.stat(path)).isFile);
      }
    }));
}

function fakeContainer(config: Awaited<ReturnType<typeof dockerConfig>>) {
  const paths = dockerPaths(config);
  const calls: Array<readonly string[]> = [];
  const container = {
    Id: newID,
    Config: { Labels: {} as Record<string, string>, Env: [] as string[] },
    State: {
      Status: "running",
      Running: true,
      StartedAt: "2026-12-11T19:00:00Z",
    },
    Mounts: [{
      Type: "bind",
      Source: paths.home,
      Destination: config.home,
      RW: true,
    }],
  };
  let present = false;
  const runner: PodmanRunner = async (args, opts) => {
    calls.push(args);
    if (args[1] === "exists") return present ? ok() : failed("", 1);
    if (args[1] === "inspect") return ok(JSON.stringify([container]));
    if (args[0] === "port") return published();
    if (args[0] === "run") {
      present = true;
      container.Config = {
        Labels: Object.fromEntries(
          args.flatMap((arg, i) =>
            arg === "--label" ? [args[i + 1].split("=")] : []
          ),
        ),
        Env: (await Deno.readTextFile(paths.env)).trim().split("\n"),
      };
      container.State = {
        Status: "running",
        Running: true,
        StartedAt: "2026-12-11T19:00:00Z",
      };
      return ok(newID);
    }
    if (args[0] === "wait") return await whenAborted(opts?.signal);
    assertEquals(args.at(-1), container.Id);
    if (args[0] === "stop") {
      container.State = {
        ...container.State,
        Status: "exited",
        Running: false,
      };
    } else if (args[0] === "start") {
      container.State = {
        Status: "running",
        Running: true,
        StartedAt: "2026-12-11T19:01:00Z",
      };
    } else if (args[0] === "rm") {
      assert(!container.State.Running);
      assertEquals(args, ["rm", container.Id]);
      present = false;
    } else throw new Error(`Unexpected Podman call: ${args[0]}`);
    return ok();
  };
  return { container, runner, calls };
}

Deno.test("admission records the marker before publishing a view or starting the inner harness", function recordBeforeStart() {
  return withFixture(verifyAdmissionEpoch);
});

async function verifyAdmissionEpoch(
  { config }: Awaited<ReturnType<typeof fixture>>,
) {
  const fake = fakeContainer(config);
  const events: unknown[][] = [];
  const harness = createDockerHarness({
    config,
    statePath: config.data,
    runner: fake.runner,
    fetcher: () => Promise.resolve(info()),
    releases,
    recordPlaceEpoch(place, marker) {
      events.push(["record", place, marker]);
      return events.length;
    },
    status(status) {
      if (status === "running") {
        events.push(["running", harness.environmentView("test")?.epoch]);
      }
    },
    log(level, message) {
      if (
        level === "warn" &&
        message === "Could not read the container start marker"
      ) {
        events.push(["unknown"]);
      }
    },
    makeInner() {
      return inner({
        start() {
          events.push(["start", harness.environmentView("test")?.epoch]);
          return Promise.resolve();
        },
      });
    },
  });
  try {
    await harness.core.start(sink);
    assertEquals(events, [
      ["record", config.instance, `${newID}@2026-12-11T19:00:00Z`],
      ["running", 1],
      ["start", 1],
    ]);
    await harness.stopContainer();
    await harness.startContainer();
    assertEquals(events.slice(3), [
      ["record", config.instance, `${newID}@2026-12-11T19:01:00Z`],
      ["running", 4],
    ]);
  } finally {
    await harness.core.stop();
  }
  fake.container.State.StartedAt = "not a timestamp";
  const reattached = new DockerInstance(config, {
    runner: fake.runner,
    fetcher: () => Promise.resolve(info()),
    recordPlaceEpoch(place, marker) {
      events.push(["record", place, marker]);
      return events.length;
    },
    log(level, message) {
      if (
        level === "warn" &&
        message === "Could not read the container start marker"
      ) {
        events.push(["unknown"]);
      }
    },
    status(status, _cause, start) {
      if (status === "running") events.push(["running", start?.epoch]);
    },
  });
  try {
    await reattached.start(new AbortController().signal);
    assertEquals(events[5], ["unknown"]);
    assertEquals(events[6]?.slice(0, 2), ["record", config.instance]);
    assertMatch(
      String(events[6]?.[2]),
      new RegExp(`^${newID}@unknown-[0-9a-f-]+$`),
    );
    assertEquals(events.slice(7), [["running", 7]]);
  } finally {
    await reattached.stop();
  }
}

async function recordedContainer(
  config: Awaited<ReturnType<typeof dockerConfig>>,
) {
  const fake = fakeContainer(config);
  const first = new DockerInstance(config, {
    releases,
    runner: fake.runner,
    fetcher: () => Promise.resolve(info()),
  });
  try {
    await first.start(new AbortController().signal);
  } finally {
    await first.stop();
  }
  assert(fake.container.State.Running);
  fake.calls.length = 0;
  return fake;
}

function assertAttachDidNotMutatePodman(calls: Array<readonly string[]>) {
  assertEquals(
    calls.filter(([command]) =>
      ["run", "start", "stop", "rm", "kill"].includes(command)
    ),
    [],
  );
}

Deno.test("retiring the primary leaves the place watcher and secondary environment live", () =>
  withFixture(async ({ config }) => {
    const fake = await recordedContainer(config);
    let watching: AbortSignal | undefined;
    const place = createDockerPlace({
      config,
      statePath: config.data,
      attachOnly: true,
      runner(args, options) {
        if (args[0] === "wait") watching = options?.signal;
        return fake.runner(args, options);
      },
      fetcher: () => Promise.resolve(info()),
      releases,
      recordPlaceEpoch: () => 1,
    });
    const calls: string[] = [];
    function createPrimary() {
      return place.createPrimaryHarness(() =>
        inner({
          start() {
            calls.push("start");
            return Promise.resolve();
          },
          stop() {
            calls.push("stop");
            return Promise.resolve();
          },
        })
      );
    }
    const old = createPrimary();
    const next = createPrimary();
    try {
      await place.startPlace();
      const secondary = place.environmentView("secondary");
      assert(secondary);
      assert(watching);
      await old.core.start(sink);
      const before = fake.calls.length;
      await old.core.stop();
      assert(fake.container.State.Running);
      assertEquals(watching.aborted, false);
      assertEquals(place.environmentView("secondary")?.epoch, secondary.epoch);
      await next.core.start(sink);
      assertEquals(calls, ["start", "stop", "start"]);
      assertEquals(fake.calls.length, before);
      assertEquals(place.environmentView("secondary")?.epoch, secondary.epoch);
    } finally {
      await old.core.stop();
      await next.core.stop();
      await place.stopPlace();
    }
    assertEquals(watching?.aborted, true);
  }));

for (
  const fault of ["transport", 429, 503, "exists", "inspect", "port"] as const
) {
  Deno.test(`docker recorded attach stays starting and re-proves custody after ${fault}`, () =>
    withFixture(async ({ root, config, paths }) => {
      const { runner, calls } = await recordedContainer(config);
      const before = await Deno.readTextFile(paths.serviceFile);
      const { password } = JSON.parse(before);
      const statuses: string[] = [];
      const logs: string[] = [];
      const waiting = Promise.withResolvers<string>();
      const release = Promise.withResolvers<void>();
      const watched = Promise.withResolvers<string>();
      const podmanFault = fault === "exists" || fault === "inspect" ||
        fault === "port";
      const podmanMessage = `fixture Podman ${fault} failure`;
      const detail = `${podmanMessage}: ${password} dont-log-this`;
      let available = false;
      let probes = 0, innerStarts = 0;
      const harness = createDockerHarness({
        config,
        statePath: root,
        attachOnly: true,
        readyTimeout: 50,
        releases,
        runner: (args, opts) => {
          if (
            !available && podmanFault &&
            (args[0] === fault || args[1] === fault)
          ) {
            calls.push(args);
            return fault === "inspect"
              ? Promise.reject(new Error(detail))
              : Promise.resolve(failed(detail));
          }
          if (args[0] === "wait") watched.resolve(args[1]);
          return runner(args, opts);
        },
        makeInner: () =>
          inner({
            start() {
              ++innerStarts;
              return Promise.resolve();
            },
          }),
        fetcher: () => {
          ++probes;
          if (available) return Promise.resolve(info());
          if (fault === "transport") {
            return Promise.reject(
              new TypeError(
                `fixture transport failure: ${password} Basic ${
                  btoa(`opencode:${password}`)
                } dont-log-this`,
              ),
            );
          }
          return Promise.resolve(
            typeof fault === "number"
              ? new Response(null, { status: fault })
              : info(),
          );
        },
        sleep: async (_ms, signal) => {
          waiting.resolve("backoff");
          await release.promise;
          signal.throwIfAborted();
        },
        status(status) {
          statuses.push(status);
          if (status !== "starting") waiting.resolve(status);
        },
        log: (_level, message) => logs.push(message),
      });
      const starting = harness.core.start(sink);
      void starting.catch(() => {});
      try {
        assertEquals(
          await bounded("transient reattach disposition", waiting.promise),
          "backoff",
        );
        assertEquals(statuses.at(-1), "starting");
        assertEquals(innerStarts, 0);
        assertEquals(probes === 0, podmanFault);
        const diagnostic = logs.find((line) => line.includes("reattach retry"));
        assert(diagnostic);
        assertStringIncludes(
          diagnostic,
          podmanFault
            ? podmanMessage
            : fault === "transport"
            ? "fixture transport failure"
            : `HTTP ${fault}`,
        );
        assert(!diagnostic.includes(password));
        assert(!diagnostic.includes(btoa(`opencode:${password}`)));
        assert(!diagnostic.includes("dont-log-this"));
        const attempt = calls.length;
        const failedProbes = probes;
        if (fault !== "exists") {
          assert(calls.some((args) => args[1] === "inspect"));
        }
        await assertRejects(
          () => Deno.stat(paths.activeServiceFile),
          Deno.errors.NotFound,
        );
        available = true;
        release.resolve();
        assertEquals(
          await bounded("watching reattached container", watched.promise),
          newID,
        );
        assert(probes > failedProbes);
        assertEquals(innerStarts, 1);
        assertEquals(new Set(statuses), new Set(["starting", "running"]));
        assertEquals(statuses.at(-1), "running");
        assert(calls.slice(attempt).some((args) => args[1] === "inspect"));
        assert(
          calls.slice(attempt).some(([verb, id]) =>
            verb === "port" && id === newID
          ),
        );
        assertEquals(await Deno.readTextFile(paths.serviceFile), before);
        assertEquals(
          JSON.parse(await Deno.readTextFile(paths.activeServiceFile)),
          JSON.parse(before),
        );
        assertAttachDidNotMutatePodman(calls);
      } finally {
        const stopping = harness.core.stop();
        release.resolve();
        await Promise.all([stopping, starting.catch(() => {})]);
      }
    }));
}

for (const held of ["sleep", "fetch"] as const) {
  Deno.test(`docker shutdown cancels and joins recorded reattach during held ${held}`, () =>
    withFixture(async ({ root, config, paths }) => {
      const { runner, calls, container } = await recordedContainer(config);
      const before = await Deno.readTextFile(paths.serviceFile);
      const entered = Promise.withResolvers<string>();
      const aborted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const trace: string[] = [];
      const statuses: string[] = [];
      let probes = 0, innerStarts = 0;
      async function hold(signal: AbortSignal) {
        const onAbort = () => {
          trace.push("abort");
          aborted.resolve();
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        entered.resolve(held);
        try {
          await release.promise;
          signal.throwIfAborted();
        } finally {
          signal.removeEventListener("abort", onAbort);
          trace.push("cleanup");
        }
      }
      const harness = createDockerHarness({
        config,
        statePath: root,
        attachOnly: true,
        readyTimeout: held === "sleep" ? 50 : 5_000,
        releases,
        runner,
        makeInner: () =>
          inner({
            start() {
              ++innerStarts;
              return Promise.resolve();
            },
          }),
        fetcher: async (_input, init) => {
          ++probes;
          if (held === "sleep") return new Response(null, { status: 503 });
          assert(init?.signal);
          await hold(init.signal);
          return info();
        },
        sleep: (_ms, signal) => hold(signal),
        status(status) {
          statuses.push(status);
          if (status !== "starting") entered.resolve(status);
        },
      });
      const starting = harness.core.start(sink);
      void starting.catch(() => {});
      try {
        assertEquals(
          await bounded("reattach held operation", entered.promise),
          held,
        );
        const probesAtShutdown = probes;
        assertEquals(trace, []);
        const stopping = harness.core.stop().then(() => trace.push("stopped"));
        await bounded("shutdown aborts held reattach", aborted.promise);
        assertEquals(trace, ["abort"]);
        release.resolve();
        await bounded("shutdown joins held reattach cleanup", stopping);
        assertEquals(trace, ["abort", "cleanup", "stopped"]);
        assertEquals(probes, probesAtShutdown);
        assertEquals(innerStarts, 0);
        assertEquals(new Set(statuses), new Set(["starting"]));
        assert(container.State.Running);
        assertAttachDidNotMutatePodman(calls);
        assertEquals(await Deno.readTextFile(paths.serviceFile), before);
        await assertRejects(
          () => Deno.stat(paths.activeServiceFile),
          Deno.errors.NotFound,
        );
      } finally {
        const stopping = harness.core.stop();
        release.resolve();
        await Promise.all([stopping, starting.catch(() => {})]);
      }
    }));
}

Deno.test("docker explicit Stop at registration commit joins the admitted inner startup", () =>
  withFixture(async ({ root, config }) => {
    const { runner, calls } = await recordedContainer(config);
    const innerEntered = Promise.withResolvers<void>();
    const releaseInner = Promise.withResolvers<void>();
    const statuses: string[] = [];
    let explicitStop: Promise<void> | undefined;
    let available = false;
    let innerStarts = 0;
    const harness = createDockerHarness({
      config,
      statePath: root,
      attachOnly: true,
      readyTimeout: 50,
      releases,
      runner,
      makeInner: () =>
        inner({
          start() {
            ++innerStarts;
            innerEntered.resolve();
            return releaseInner.promise;
          },
        }),
      fetcher: () =>
        Promise.resolve(
          available ? info() : new Response(null, { status: 503 }),
        ),
      sleep: () => {
        available = true;
        return Promise.resolve();
      },
      status(status) {
        statuses.push(status);
        if (status === "running" && !explicitStop) {
          explicitStop = harness.stopContainer();
          void explicitStop.catch(() => {});
        }
      },
    });
    const starting = harness.core.start(sink);
    void starting.catch(() => {});
    try {
      await bounded(
        "committed registration starts the inner adapter",
        innerEntered.promise,
      );
      assert(explicitStop);
      assertEquals(calls.filter(([command]) => command === "stop"), []);
      releaseInner.resolve();
      await bounded(
        "explicit Stop joins the admitted inner adapter",
        explicitStop,
      );
      assertEquals(innerStarts, 1);
      assertEquals(calls.filter(([command]) => command === "stop"), [[
        "stop",
        "-t",
        "10",
        newID,
      ]]);
      assertEquals(statuses.at(-1), "stopped");
      assert(!statuses.includes("error"));
    } finally {
      releaseInner.resolve();
      await Promise.all([harness.core.stop(), starting.catch(() => {})]);
    }
  }));

for (
  const mismatch of [
    "instance",
    "data",
    "install",
    "ID",
    "bind",
    "registration",
    "port",
    "auth",
    "version",
    "PID",
  ] as const
) {
  Deno.test(`docker needs recovery on wrong ${mismatch} without touching live work`, () =>
    withFixture(async ({ root, config, paths }) => {
      const { container, runner, calls } = fakeContainer(config);
      const statuses: string[] = [];
      let innerStarts = 0;
      let probes = 0;
      let wrongPort = false;
      const opts = {
        config,
        releases,
        runner: ((args, options) =>
          wrongPort && args[0] === "port"
            ? Promise.resolve(published(41415))
            : runner(args, options)) satisfies PodmanRunner,
        statePath: root,
        makeInner: () =>
          inner({
            start: () => {
              ++innerStarts;
              return Promise.resolve();
            },
          }),
        status: (status: string) =>
          statuses.push(status),
      };
      const first = createDockerHarness({
        ...opts,
        fetcher: () => Promise.resolve(info()),
      });
      await first.core.start(sink);
      await first.core.stop();
      wrongPort = mismatch === "port";
      if (
        mismatch === "instance" || mismatch === "data" || mismatch === "install"
      ) {
        container.Config.Labels[`otk.${mismatch}`] = "wrong";
      }
      if (mismatch === "ID") container.Id = oldID;
      if (mismatch === "bind") container.Mounts[0].Source = root;
      if (mismatch === "registration") {
        const record = JSON.parse(await Deno.readTextFile(paths.serviceFile));
        await Deno.writeTextFile(
          paths.serviceFile,
          JSON.stringify({ ...record, password: "wrong" }),
        );
      }
      const before = await Deno.readTextFile(paths.serviceFile);
      const offset = calls.length;
      const needsRecovery = Promise.withResolvers<void>();
      const second = createDockerHarness({
        ...opts,
        attachOnly: mismatch === "PID",
        status(status) {
          opts.status(status);
          if (status === "needs-recovery") needsRecovery.resolve();
        },
        fetcher: () => {
          ++probes;
          return Promise.resolve(
            mismatch === "auth"
              ? new Response(null, { status: 401 })
              : mismatch === "PID"
              ? info(undefined, 2)
              : info("2.3.0"),
          );
        },
      });
      try {
        await second.core.start(sink);
        await bounded(
          "definitive mismatch needs recovery",
          needsRecovery.promise,
        );
        assertEquals(statuses.at(-1), "needs-recovery");
        assertEquals(innerStarts, 1);
        assertEquals(
          probes,
          mismatch === "auth" || mismatch === "version" || mismatch === "PID"
            ? 1
            : 0,
        );
      } finally {
        await second.core.stop();
      }
      assertEquals(
        calls.slice(offset).filter((args) => args[0] !== "port").map((args) =>
          args[1]
        ),
        [
          "exists",
          "inspect",
        ],
      );
      assertEquals(await Deno.readTextFile(paths.serviceFile), before);
      await assertRejects(
        () => Deno.stat(paths.activeServiceFile),
        Deno.errors.NotFound,
      );
    }));
}

for (const matches of [true, false]) {
  Deno.test(`docker explicit Stop persists and Start ${matches ? "reuses" : "recreates"} the stopped launch`, () =>
    withFixture(async ({ config, resolve, paths }) => {
      const { container, runner, calls } = fakeContainer(config);
      const ports = {
        releases,
        runner,
        fetcher: () => Promise.resolve(info()),
      };
      const signal = new AbortController().signal;
      const first = new DockerInstance(config, ports);
      await first.start(signal);
      await first.halt(signal);
      assertEquals(calls.at(-1), ["stop", "-t", "10", newID]);
      const edited = await resolve({
        image: "localhost/edited",
        network: "host",
      });
      const second = new DockerInstance(edited, ports);
      const offset = calls.length;
      await second.start(signal);
      assert(!second.running);
      assertEquals(calls.slice(offset).map((args) => args[0]), [
        "container",
        "container",
      ]);
      if (!matches) container.Config.Labels["otk.launch"] = "wrong";
      await second.start(signal, true);
      assert(second.running);
      const effects = calls.slice(offset).filter((args) =>
        args[0] !== "container"
      );
      if (matches) {
        assertEquals(effects, [["start", newID], ["port", newID, "4096/tcp"]]);
      } else {
        assertEquals(effects.map((args) => args[0]), ["rm", "run", "port"]);
        assert(
          effects[1].includes(config.image) &&
            !effects[1].includes(edited.image),
        );
      }
      assertEquals(
        (await Deno.stat(join(paths.control, "launch.json"))).mode! & 0o777,
        0o600,
      );
      await second.stop();
    }));
}

Deno.test("docker partial startup detaches, preserves a launched ID, and redacts errors", () =>
  withFixture(async ({ root, resolve, paths }) => {
    for (
      const stage of [
        "validation",
        "releases",
        "container",
        "run",
        "version",
        "timeout",
        "registration",
        "inner",
      ] as const
    ) {
      const config = await resolve();
      const trace: string[] = [], logs: string[] = [];
      let password = "";
      const harness = createDockerHarness({
        config,
        releases: () => {
          if (stage !== "releases") return releases();
          trace.push("releases");
          return Promise.reject(new Error("RELEASES"));
        },
        statePath: root,
        log: (_level, line) => logs.push(line),
        readyTimeout: stage === "timeout" ? 5 : 1000,
        makeInner: () =>
          inner({
            start: () => {
              trace.push("inner.start");
              return Promise.reject(new Error("INNER"));
            },
            stop: () => {
              trace.push("inner.stop");
              return Promise.resolve();
            },
          }),
        fetcher: async () => {
          if (stage === "registration") await Deno.mkdir(paths.serviceFile);
          return stage === "timeout"
            ? new Response(null, { status: 401 })
            : info(stage === "version" ? "2.3.0" : undefined);
        },
        runner: async (args) => {
          const [verb] = args;
          trace.push(verb);
          if (verb === "container") {
            return failed("", stage === "container" ? 125 : 1);
          }
          if (verb === "run") {
            password = /^OPENCODE_PASSWORD=(.+)$/m.exec(
              await Deno.readTextFile(paths.env),
            )![1];
            if (stage === "run") {
              await Deno.writeTextFile(
                args[args.indexOf("--cidfile") + 1],
                newID,
              );
              return failed(`RUN: ${password} dont-log-this`);
            }
            return ok(newID);
          }
          if (verb === "logs") {
            return ok(
              `SECRET LOG: ${password} ${
                btoa(`opencode:${password}`)
              } dont-log-this`,
            );
          }
          if (verb === "port") return published();
          if (verb === "stop") {
            assertEquals(args.at(-1), newID);
            return ok();
          }
          throw new Error(`unexpected ${verb}`);
        },
      });
      if (stage === "validation") await Deno.remove(config.mounts[0]);
      const recovery = ["version", "timeout", "registration"].includes(stage);
      const error = recovery
        ? (await harness.core.start(sink), logs.join("\n"))
        : await assertRejects(() => harness.core.start(sink));
      await harness.core.stop();
      if (stage === "validation") {
        assertEquals(trace, ["container"]);
        await Deno.mkdir(config.mounts[0]);
      }
      if (stage === "releases") assertEquals(trace, ["container", "releases"]);
      if (stage === "container") assertEquals(trace, ["container"]);
      if (stage === "run") {
        assertEquals(trace, ["container", "run"]);
        assertStringIncludes(String(error), "RUN:");
      }
      if (recovery) {
        assertEquals(trace, ["container", "run", "port", "logs"]);
        assertStringIncludes(
          String(error),
          "SECRET LOG: [redacted] [redacted] [redacted]",
        );
      }
      if (stage === "inner") {
        assertEquals(trace, [
          "container",
          "run",
          "port",
          "inner.start",
          "inner.stop",
        ]);
      }
      assert(!String(error).includes("dont-log-this"));
      if (password) assert(!String(error).includes(password));
      await assertRejects(
        () => Deno.stat(paths.activeServiceFile),
        Deno.errors.NotFound,
      );
      if (trace.includes("run")) {
        const launch = join(paths.control, "launch.json");
        assertEquals(JSON.parse(await Deno.readTextFile(launch)).id, newID);
        assert((await Deno.stat(paths.env)).isFile);
        await Deno.remove(launch);
      }
      if (stage === "registration") await Deno.remove(paths.serviceFile);
    }
  }));

Deno.test("docker watcher retries with capped backoff, rotates registration, and joins on stop", () =>
  withFixture(async ({ root, config, paths }) => {
    const sleeps: number[] = [];
    const initialExit = Promise.withResolvers<ReturnType<typeof ok>>();
    const restarted = Promise.withResolvers<void>();
    let runs = 0, innerStarts = 0;
    const harness = createDockerHarness({
      config,
      releases,
      statePath: root,
      makeInner: () =>
        inner({
          start: () => {
            ++innerStarts;
            return Promise.resolve();
          },
        }),
      fetcher: () => Promise.resolve(info()),
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      runner: (args, opts) => {
        if (args[0] === "container") return Promise.resolve(failed("", 1));
        if (args[0] === "run") {
          ++runs;
          return Promise.resolve(
            runs === 1 ? ok(oldID) : runs < 9 ? failed() : ok(newID),
          );
        }
        if (args[0] === "port") return Promise.resolve(published(39999 + runs));
        if (args[0] === "wait") {
          if (args[1] === oldID) return initialExit.promise;
          restarted.resolve();
          return whenAborted(opts?.signal);
        }
        return Promise.resolve(ok());
      },
    });
    await harness.core.start(sink);
    const before = JSON.parse(await Deno.readTextFile(paths.serviceFile));
    initialExit.resolve(ok("137"));
    try {
      await restarted.promise;
      const after = JSON.parse(await Deno.readTextFile(paths.serviceFile));
      assertEquals(sleeps, [
        1000,
        2000,
        4000,
        8000,
        16000,
        30000,
        30000,
        30000,
      ]);
      assertEquals(innerStarts, 1);
      assertEquals(after.url, "http://127.0.0.1:40008");
      assert(after.password !== before.password && after.id !== before.id);
    } finally {
      await harness.core.stop();
    }
    await assertRejects(
      () => Deno.stat(paths.activeServiceFile),
      Deno.errors.NotFound,
    );
  }));
