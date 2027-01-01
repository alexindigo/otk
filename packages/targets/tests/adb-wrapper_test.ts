// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  adbWrapperMarker,
  installTargets,
  isManagedAdbWrapper,
  renderAdbCliWrapper,
  renderAdbLaunchShim,
} from "../mod.ts";
import { createAdbBrokerProxy } from "@otk/target-adb";
import { FakeAdbServer } from "../../../tests/support/fake-adb.ts";

const decoder = new TextDecoder();

Deno.test("ADB shim delegates live, wrapper installs atomically, custom/symlink conflicts are preserved", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  try {
    const shim = root + "/adb";
    await Deno.writeTextFile(shim, renderAdbLaunchShim(), { mode: 0o700 });
    const missing = await new Deno.Command(shim, { env: { HOME: root } })
      .output();
    assertEquals(missing.code, 127);
    const directory = await installTargets(root);
    assertEquals(
      directory.adbSocketPath,
      root + "/.local/share/otk-targets/adb.sock",
    );
    assertEquals(
      await Deno.readTextFile(directory.adbCliPath),
      renderAdbCliWrapper(),
    );
    assertEquals((await Deno.lstat(directory.adbCliPath)).mode! & 0o777, 0o700);
    assert(isManagedAdbWrapper(renderAdbCliWrapper()));
    assert(!isManagedAdbWrapper("#!/bin/sh\ncustom"));
    await Deno.writeTextFile(
      directory.adbCliPath,
      `#!/usr/bin/env python3\n${adbWrapperMarker}\nprint("old")\n`,
    );
    await installTargets(root);
    assertEquals(
      await Deno.readTextFile(directory.adbCliPath),
      renderAdbCliWrapper(),
    );
    const version = await new Deno.Command(shim, {
      args: ["version"],
      env: { HOME: root },
    }).output();
    assertEquals(version.code, 0);
    assert(decoder.decode(version.stdout).includes("OTK scoped"));
    await Deno.writeTextFile(directory.adbCliPath, "#!/bin/sh\ncustom");
    await assertRejects(() => installTargets(root), Error, "non-OTK");
    await Deno.remove(directory.adbCliPath);
    await Deno.symlink(root + "/user-file", directory.adbCliPath);
    await assertRejects(() => installTargets(root), Error, "existing file");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Python forward/reverse deny before existence checks, native lookup/delegation or socket access", async () => {
  const home = await Deno.makeTempDir({ prefix: "a-" });
  const directory = await installTargets(home);
  const python = `
import runpy,sys
d=runpy.run_path(sys.argv[1])
g=d["main"].__globals__
def forbidden(*args):
    raise AssertionError("unexpected "+sys.argv[2]+" dependency access")
g["real_adb"]=forbidden
g["os"].path.exists=forbidden
g["os"].execv=forbidden
g["socket"].socket=forbidden
g["connect"]=forbidden
try:
    d["main"](sys.argv[3:])
except ValueError as error:
    print(str(error), file=sys.stderr)
    sys.exit(1)
`;
  try {
    for (const route of ["native", "fallback"]) {
      for (const selector of [[], ["-s", "A"], ["-d"]]) {
        for (const command of ["forward", "reverse"]) {
          for (
            const args of [
              [],
              ["--list"],
              ["tcp:0", "tcp:1"],
              ["--no-rebind", "tcp:1", "localabstract:name"],
              ["--remove", "tcp:1"],
              ["--remove-all"],
            ]
          ) {
            const result = await new Deno.Command("python3", {
              args: [
                "-c",
                python,
                directory.adbCliPath,
                route,
                ...selector,
                command,
                ...args,
              ],
              clearEnv: true,
              env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: home },
              stdin: "null",
            }).output();
            assertEquals(result.code, 1, decoder.decode(result.stderr));
            assertEquals(decoder.decode(result.stdout), "");
            assertEquals(
              decoder.decode(result.stderr),
              `${command} is disabled by the OTK ADB broker\n`,
            );
          }
        }
      }
    }
    const help = await new Deno.Command(directory.adbCliPath, {
      args: ["--help"],
      env: { HOME: home, TMPDIR: home },
    }).output();
    assertEquals(help.code, 0);
    assert(!/forward|reverse/.test(decoder.decode(help.stdout)));
    assert(
      decoder.decode(help.stdout).includes(
        "shell/exec-out/logcat/push/pull/install/uninstall/get-state/wait-for-device",
      ),
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("standalone Python ADB fallback runs devices, shell, exec, sync and install over the scoped proxy", async () => {
  const home = await Deno.makeTempDir({ prefix: "a-" });
  const directory = await installTargets(home);
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: directory.adbSocketPath,
    validateDirectory: directory.validate,
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  // Force the no-android-tools code path regardless of the test guest's installed packages.
  const python =
    'import runpy,sys; d=runpy.run_path(sys.argv[1]); d["main"].__globals__["real_adb"]=lambda:None; sys.exit(d["main"](sys.argv[2:]))';
  const run = (args: string[]) =>
    new Deno.Command("python3", {
      args: ["-c", python, directory.adbCliPath, ...args],
      clearEnv: true,
      env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: home },
      stdin: "null",
    }).output();
  try {
    const devices = await run(["devices", "-l"]);
    assertEquals(devices.code, 0, decoder.decode(devices.stderr));
    assert(decoder.decode(devices.stdout).includes("Pixel_10a"));
    assert(!decoder.decode(devices.stdout).includes("Secret"));
    for (
      const flag of ["-H", "-P", "-L", "-Hhost", "-P5037", "-Ltcp:host:5037"]
    ) assertEquals((await run([flag, "x", "devices"])).code, 1);
    assertEquals((await run(["-s", "B", "get-state"])).code, 1);
    assertEquals((await run(["kill-server"])).code, 1);
    for (
      const command of [
        ["get-state"],
        ["wait-for-device"],
        ["shell", "echo", "hello"],
        ["exec-out", "cat", "file"],
        ["logcat", "-d"],
      ]
    ) {
      const result = await run(command);
      assertEquals(
        result.code,
        0,
        `${command}: ${decoder.decode(result.stderr)}`,
      );
    }
    const local = home + "/source";
    await Deno.writeTextFile(local, "apk bytes");
    const pushed = await run(["push", local, "/data/local/tmp/file"]);
    assertEquals(pushed.code, 0, decoder.decode(pushed.stderr));
    assertEquals(
      decoder.decode(server.files.get("/data/local/tmp/file")),
      "apk bytes",
    );
    const pulled = await run(["pull", "/data/local/tmp/file", home + "/dest"]);
    assertEquals(pulled.code, 0, decoder.decode(pulled.stderr));
    assertEquals(await Deno.readTextFile(home + "/dest"), "apk bytes");
    await Deno.writeTextFile(home + "/dest", "keep me");
    assertEquals((await run(["pull", "/missing", home + "/dest"])).code, 1);
    assertEquals(await Deno.readTextFile(home + "/dest"), "keep me");
    const installed = await run(["install", "-r", local]);
    assertEquals(installed.code, 0, decoder.decode(installed.stderr));
    assert(
      server.shells.some((s) =>
        s.startsWith("pm install -r /data/local/tmp/otk-install-")
      ),
    );
    assert(
      server.shells.some((s) =>
        s.startsWith("rm -f /data/local/tmp/otk-install-")
      ),
    );
    const beforeCleanup = server.shells.filter((s) =>
      s.startsWith("rm -f ")
    ).length;
    assertEquals((await run(["install", home + "/missing.apk"])).code, 1);
    assertEquals(
      server.shells.filter((s) => s.startsWith("rm -f ")).length,
      beforeCleanup + 1,
    );
    const uninstalled = await run(["uninstall", "-k", "org.example.test"]);
    assertEquals(uninstalled.code, 0, decoder.decode(uninstalled.stderr));
    const beforeDenied = [...server.requests];
    for (const name of ["forward", "reverse"]) {
      for (
        const args of [["--list"], ["tcp:0", "tcp:2"], ["--remove", "tcp:1"], [
          "--remove-all",
        ]]
      ) {
        const result = await run([name, ...args]);
        assertEquals(result.code, 1);
        assert(
          decoder.decode(result.stderr).includes(
            `${name} is disabled by the OTK ADB broker`,
          ),
        );
        assertEquals(server.requests, beforeDenied);
      }
    }
    assertEquals((await run(["uninstall"])).code, 1);
    const rejectedEmulator = await run(["-e", "install", local]);
    assertEquals(rejectedEmulator.code, 1);
    assert(decoder.decode(rejectedEmulator.stderr).includes("use -s SERIAL"));
    for (const command of ["shell", "exec-out"]) {
      const result = await run([command, "pm list packages | grep foo"]);
      assertEquals(result.code, 0, decoder.decode(result.stderr));
      assert(server.requests.includes(
        (command === "shell" ? "shell,v2,raw:" : "exec:") +
          "pm list packages | grep foo",
      ));
    }
    assertEquals((await run(["logcat", "-d", "tag with spaces"])).code, 0);
    assert(server.requests.includes("exec:logcat -d 'tag with spaces'"));
    await Deno.chmod(local, 0o6751);
    for (const remote of ["/sdcard", "/sdcard/"]) {
      const result = await run(["push", local, remote]);
      assertEquals(result.code, 0, decoder.decode(result.stderr));
      assert(server.syncRequests.includes("STAT:" + remote));
      assertEquals(
        decoder.decode(server.files.get("/sdcard/source")),
        "apk bytes",
      );
      assertEquals(server.fileModes.get("/sdcard/source"), 0o100751);
    }
    assertEquals(server.unexpectedRequests, []);
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Python ADB native delegation forces the Unix socket and removes server environment overrides", async () => {
  const home = await Deno.makeTempDir({ prefix: "a-" });
  try {
    const directory = await installTargets(home);
    await Deno.writeTextFile(directory.adbSocketPath, "");
    const native = home + "/native";
    await Deno.writeTextFile(
      native,
      '#!/usr/bin/python3\nimport os,sys,json\nprint(json.dumps({"args":sys.argv[1:],"override":os.getenv("ADB_SERVER_SOCKET")}))\n',
      { mode: 0o700 },
    );
    const python =
      'import runpy,sys; d=runpy.run_path(sys.argv[1]); d["main"].__globals__["real_adb"]=lambda:sys.argv[2]; d["main"](["devices"])';
    const result = await new Deno.Command("python3", {
      args: ["-c", python, directory.adbCliPath, native],
      env: { HOME: home, ADB_SERVER_SOCKET: "tcp:unsafe:5037" },
    }).output();
    assertEquals(result.code, 0, decoder.decode(result.stderr));
    assertEquals(JSON.parse(decoder.decode(result.stdout)), {
      args: ["-L", "localfilesystem:" + directory.adbSocketPath, "devices"],
      override: null,
    });
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("ADB global option validation stops at the subcommand in native and fallback routes", async () => {
  const home = await Deno.makeTempDir({ prefix: "a-" });
  const directory = await installTargets(home);
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: directory.adbSocketPath,
    resolveAllowedDevices: () => [{ serial: "DEV1", adbPort: server.port }],
  });
  const native = home + "/native";
  await Deno.writeTextFile(
    native,
    "#!/usr/bin/python3\nimport json,sys\nprint(json.dumps(sys.argv[1:]))\n",
    { mode: 0o700 },
  );
  const python =
    'import runpy,sys; d=runpy.run_path(sys.argv[1]); native=sys.argv[2]; d["main"].__globals__["real_adb"]=lambda:None if native=="fallback" else native; sys.exit(d["main"](sys.argv[3:]))';
  const run = (route: string, args: string[]) =>
    new Deno.Command("python3", {
      args: ["-c", python, directory.adbCliPath, route, ...args],
      clearEnv: true,
      env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: home },
      stdin: "null",
    }).output();
  try {
    for (const route of ["fallback", native]) {
      for (
        const args of [
          ["-H", "1.2.3.4", "devices"],
          ["-P", "5038", "devices"],
          ["-L", "tcp:127.0.0.1:5037", "shell", "id"],
          ["-s", "DEV1", "-H", "1.2.3.4", "shell", "id"],
          ["-Hhost", "devices"],
          ["-P5037", "devices"],
          ["-Llocalfilesystem:other", "devices"],
          ["--server", "other", "devices"],
          ["--server-address=other", "devices"],
          ["-t", "1", "shell", "id"],
          ["-a", "devices"],
        ]
      ) {
        const result = await run(route, args);
        assert(
          result.code !== 0,
          `${route}: global override ${args} must be rejected`,
        );
      }
      for (
        const args of [
          ["shell", "ls", "-L", "/data/local/tmp"],
          ["shell", "df", "-H"],
          ["-s", "DEV1", "shell", "curl", "-L", "https://example.com"],
          ["shell", "ps", "-P"],
          ["shell", "echo", "--server=remote-data"],
          ["-d", "shell", "df", "-H"],
        ]
      ) {
        const result = await run(route, args);
        assertEquals(
          result.code,
          0,
          `${route} ${args}: ${decoder.decode(result.stderr)}`,
        );
        if (route === native) {
          assertEquals(JSON.parse(decoder.decode(result.stdout)), [
            "-L",
            "localfilesystem:" + directory.adbSocketPath,
            ...args,
          ]);
        } else {
          assertEquals(
            server.shells.at(-1),
            args.slice(args.indexOf("shell") + 1).join(" "),
          );
        }
      }
    }
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(home, { recursive: true });
  }
});
