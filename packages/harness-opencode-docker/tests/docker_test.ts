// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join, relative } from "@std/path";
import type { Harness, HarnessSink } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
import { dockerConfig } from "../config.ts";
import {
  type ContainerTemplate,
  validateContainerTemplate,
} from "../template.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";
import { createDockerHarness } from "../harness.ts";
import { DockerInstance, dockerPaths } from "../instance.ts";
import type { PodmanRunner } from "../podman.ts";

const newID = "a".repeat(64);
const oldID = "b".repeat(64);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const failed = (stderr = "", code = 125) => ({ code, stdout: "", stderr });
const info = (version = "2.2.6") => Response.json({ version, pid: 1 });
const sink = {} as HarnessSink;
const binaries = { opencode: "/verified/opencode", claude: "/verified/claude" };
const releases = () => Promise.resolve(binaries);

Deno.test("docker login hint augments only structured provider-auth prompt rejection", () =>
  withFixture(async ({ root, config }) => {
    let failure: OperationFailure;
    const backend = inner();
    const harness = createDockerHarness({
      config,
      releases,
      statePath: root,
      choosePort: () => 41414,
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
  return { root, config, resolve, paths: dockerPaths(config) };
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
      version: "2.2.6",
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
        choosePort: () => 41414,
        fetcher: () => Promise.resolve(info()),
        makeInner: () => inner(),
        runner: async (args, opts) => {
          if (args[0] === "container") return failed("", 1);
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

Deno.test("docker refuses private home symlinks before Podman runs", () =>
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
      runner: () => {
        throw new Error("unexpected Podman call");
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
              "OTK_OPENCODE_SERVER=http://127.0.0.1:41414\n",
            );
            assertStringIncludes(
              await Deno.readTextFile(paths.cli),
              'exec /usr/local/lib/otk/opencode --server "$OTK_OPENCODE_SERVER" "$@"',
            );
            assertEquals((await Deno.stat(paths.cli)).mode! & 0o777, 0o700);
            assertEquals((await Deno.stat(paths.env)).mode! & 0o777, 0o600);
            assertEquals((await Deno.stat(paths.control)).mode! & 0o777, 0o700);
            const zip = args.indexOf("--cidfile") + 1;
            assertStringIncludes(args[zip], `${paths.control}/run-`);
            assertEquals(args, [
              "run",
              "-d",
              "--rm",
              "--init",
              "--name",
              "otk-oc-work",
              "--hostname",
              "otk-oc-work",
              "--label",
              "otk.instance=work",
              "--label",
              `otk.data=${config.data}`,
              "--userns=keep-id",
              network === "pasta"
                ? "--network=pasta:-a,10.0.2.15,-n,24,-g,10.0.2.2"
                : "--network=host",
              "--env-file",
              paths.env,
              "--cidfile",
              args[zip],
              "--workdir",
              `${root}/project`,
              ...(network === "pasta" ? ["-p", "127.0.0.1:41414:41414"] : []),
              "-v",
              `${paths.home}:${root}:rw`,
              "-v",
              `${root}/.config/opencode:${root}/.config/opencode:rw`,
              "-v",
              `${root}/assets:${root}/assets:ro`,
              "-v",
              `${root}/project:${root}/project:rw`,
              "-v",
              `${binaries.opencode}:/usr/local/lib/otk/opencode:ro`,
              "-v",
              `${paths.cli}:/usr/local/bin/opencode:ro`,
              "-v",
              `${binaries.claude}:/usr/local/bin/claude:ro`,
              "--entrypoint",
              "/usr/local/lib/otk/opencode",
              config.image,
              "serve",
              "--hostname",
              network === "host" ? "127.0.0.1" : "0.0.0.0",
              "--port",
              "41414",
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
          assertEquals(record.version, "2.2.6");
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
            serviceFile: paths.serviceFile,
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
        "releases",
        "container",
        "run",
        "ready",
        "inner.start",
        "wait",
        "inner.stop",
        "stop",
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
        () => Deno.stat(paths.serviceFile),
        Deno.errors.NotFound,
      );
      await assertRejects(() => Deno.stat(paths.env), Deno.errors.NotFound);
      await assertRejects(() => Deno.stat(paths.cli), Deno.errors.NotFound);
    }));
}

Deno.test("docker refuses a same-name container unless both ownership labels match", () =>
  withFixture(async ({ root, config }) => {
    for (
      const [label, vanished] of [
        ["otk.instance", false],
        ["otk.data", false],
        [undefined, false],
        [undefined, true],
      ] as const
    ) {
      const removed: string[] = [];
      const harness = createDockerHarness({
        config,
        releases,
        statePath: root,
        makeInner: () => inner(),
        fetcher: () => Promise.resolve(info()),
        runner: (args, opts) => {
          if (args[0] === "container" && args[1] === "exists") {
            if (args[2] === oldID) {
              assert(vanished);
              assertEquals(removed, [oldID]);
              return Promise.resolve(failed("", 1));
            }
            assertEquals(args[2], "otk-oc-work");
            return Promise.resolve(ok());
          }
          if (args[1] === "inspect") {
            const labels = {
              "otk.instance": config.instance,
              "otk.data": config.data,
            };
            if (label) labels[label] = "wrong";
            return Promise.resolve(ok(`${oldID}\n${JSON.stringify(labels)}`));
          }
          if (args[0] === "rm") {
            removed.push(args.at(-1)!);
            if (vanished) return Promise.resolve(failed("no such container"));
          }
          if (args[0] === "run") return Promise.resolve(ok(newID));
          if (args[0] === "wait") return whenAborted(opts?.signal);
          return Promise.resolve(ok());
        },
      });
      if (label) {
        await assertRejects(
          () => harness.core.start(sink),
          Error,
          "without both matching OTK labels",
        );
      } else await harness.core.start(sink);
      await harness.core.stop();
      assertEquals(removed, label ? [] : [oldID]);
    }
  }));

for (
  const [state, code, error] of [
    ["already gone", 1, undefined],
    ["still present", 0, "Podman stop failed (125): stop error"],
    ["unknown", 125, "Podman container exists failed (125): storage error"],
  ] as const
) {
  Deno.test(`docker release after a failed stop: container ${state}`, () =>
    withFixture(async ({ config, paths }) => {
      const commands: Array<readonly string[]> = [];
      const instance = new DockerInstance(config, {
        releases,
        fetcher: () => Promise.resolve(info()),
        runner: (args) => {
          if (args[0] === "run") return Promise.resolve(ok(newID));
          if (args.at(-1) === "otk-oc-work") {
            return Promise.resolve(failed("", 1));
          }
          commands.push(args);
          return Promise.resolve(
            args[0] === "stop"
              ? failed(code === 1 ? "no such container" : "stop error")
              : failed(code === 125 ? "storage error" : "", code),
          );
        },
      });
      await instance.start(new AbortController().signal);
      assert((await Deno.stat(paths.serviceFile)).isFile);
      assert((await Deno.stat(paths.env)).isFile);
      if (error) {
        await assertRejects(() => instance.stop(), Error, error);
      } else {
        await instance.stop();
        await instance.stop();
      }
      assertEquals(commands, [
        ["stop", "-t", "10", "--ignore", newID],
        ["container", "exists", newID],
      ]);
      await assertRejects(
        () => Deno.stat(paths.serviceFile),
        Deno.errors.NotFound,
      );
      await assertRejects(() => Deno.stat(paths.env), Deno.errors.NotFound);
    }));
}

Deno.test("docker partial startup rolls back acquired resources and redacts errors", () =>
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
      const trace: string[] = [];
      let password = "";
      const harness = createDockerHarness({
        config,
        releases: () => {
          if (stage !== "releases") return releases();
          trace.push("releases");
          return Promise.reject(new Error("RELEASES"));
        },
        statePath: root,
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
          if (verb === "stop") {
            assertEquals(args.at(-1), newID);
            return ok();
          }
          throw new Error(`unexpected ${verb}`);
        },
      });
      if (stage === "validation") await Deno.remove(config.mounts[0]);
      const error = await assertRejects(() => harness.core.start(sink));
      await harness.core.stop();
      if (stage === "validation") {
        assertEquals(trace, []);
        await Deno.mkdir(config.mounts[0]);
      }
      if (stage === "releases") assertEquals(trace, ["releases"]);
      if (stage === "container") assertEquals(trace, ["container"]);
      if (stage === "run") {
        assertEquals(trace, ["container", "run", "stop"]);
        assertStringIncludes(String(error), "RUN:");
      }
      if (["version", "timeout", "registration"].includes(stage)) {
        assertEquals(trace, ["container", "run", "logs", "stop"]);
        assertStringIncludes(
          String(error),
          "SECRET LOG: [redacted] [redacted] [redacted]",
        );
      }
      if (stage === "inner") {
        assertEquals(trace, [
          "container",
          "run",
          "inner.start",
          "inner.stop",
          "stop",
        ]);
      }
      assert(!String(error).includes("dont-log-this"));
      if (password) assert(!String(error).includes(password));
      await assertRejects(
        () => Deno.stat(paths.serviceFile),
        Deno.errors.NotFound,
      );
      await assertRejects(() => Deno.stat(paths.env), Deno.errors.NotFound);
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
      choosePort: () => 40000 + runs,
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
    initialExit.resolve(ok());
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
      () => Deno.stat(paths.serviceFile),
      Deno.errors.NotFound,
    );
  }));
