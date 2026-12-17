// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Call, Process } from "@otk/contract";
import { acpArgv, agyArgv, checkDependencies } from "../profile.ts";

Deno.test("ACP launch uses the owned profile and passes only the existing sign-in environment", async function testPrivateProfileLaunch() {
  const home = await Deno.makeTempDir({
    dir: Deno.env.get("TMPDIR"),
    prefix: "agy-profile-",
  });
  try {
    const [command, ...args] = acpArgv(home);
    assertEquals(command, "python3");
    assertEquals([args[0], ...args.slice(2)], ["-c", "acp", home]);
    const script =
      "#!/usr/bin/python3\nimport json, os, sys\nprint(json.dumps([sys.argv[1:], dict(os.environ)]))\n";
    await Deno.writeTextFile(`${home}/agy`, script, { mode: 0o700 });
    const path = `${home}:/usr/bin:/bin`;
    const launch = new Deno.Command(command, {
      args,
      clearEnv: true,
      env: {
        PATH: path,
        TERM: "dumb",
        LC_ALL: "C.UTF-8",
        UNRELATED: "excluded",
      },
    });
    const output = await launch.output();
    assert(output.success, new TextDecoder().decode(output.stderr));
    const [nativeArgs, env] = JSON.parse(
      new TextDecoder().decode(output.stdout),
    );
    const profile = `${home}/.otk-antigravity/profile`;
    assertEquals(nativeArgs, ["acp"]);
    assertEquals(env, {
      PATH: path,
      HOME: profile,
      GEMINI_HOME: `${profile}/.gemini`,
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      LANG: "C.UTF-8",
      TERM: "dumb",
      XDG_CONFIG_HOME: `${profile}/config`,
      XDG_DATA_HOME: `${profile}/data`,
      XDG_CACHE_HOME: `${profile}/cache`,
      XDG_STATE_HOME: `${profile}/state`,
      XDG_RUNTIME_DIR: `${profile}/runtime`,
    });
    assertEquals((await Deno.stat(profile)).mode! & 0o777, 0o700);
    await Deno.chmod(profile, 0o777);
    const refused = await launch.output();
    assertEquals(refused.code, 1);
    assertEquals(refused.stdout.byteLength, 0);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("ACP discovery distinguishes present, missing programs and a failed lookup", async function testDiscoveryOutcomes() {
  const call: Call = { signal: new AbortController().signal };
  let missing: string | undefined;
  let failed = false;
  const names: string[] = [];
  const process = {
    which({ name }, active) {
      names.push(name);
      assertEquals(active, call);
      if (failed) return Promise.reject(new Error("lookup failed"));
      return Promise.resolve(name === missing ? {} : { path: `/bin/${name}` });
    },
  } satisfies Pick<Process, "which">;
  const input = {
    environment: {
      id: "fixture",
      epoch: 1,
      facets: { process: process as Process },
    },
    settings: {},
  };
  assertEquals(await checkDependencies(input, call), { state: "present" });
  assertEquals(names, ["agy", "python3"]);
  for (const program of names.slice()) {
    missing = program;
    assertEquals(await checkDependencies(input, call), {
      state: "missing",
      text: `${program} is not installed here.`,
    });
  }
  failed = true;
  assertEquals(await checkDependencies(input, call), {
    state: "unknown",
    text: "Could not check Antigravity dependencies.",
  });
});

for (
  const [location, profile] of [
    ["HOME", 'pathlib.Path.home() / ".gemini"'],
    ["GEMINI_HOME", 'pathlib.Path(os.environ["GEMINI_HOME"])'],
  ]
) {
  Deno.test(`Antigravity probe and ACP see login credentials written via ${location}`, async function testLoginAndProbe() {
    const home = await Deno.makeTempDir({
      dir: Deno.env.get("TMPDIR"),
      prefix: "agy-signin-",
    });
    async function run([program, ...args]: readonly [string, ...string[]]) {
      const output = await new Deno.Command(program, {
        args,
        clearEnv: true,
        env: { PATH: `${home}:/usr/bin:/bin`, HOME: home },
      }).output();
      const decoder = new TextDecoder();
      assert(output.success, decoder.decode(output.stderr));
      return decoder.decode(output.stdout).trim();
    }
    try {
      await Deno.writeTextFile(
        `${home}/agy`,
        `#!/usr/bin/python3
import json, os, pathlib, sys

token = (${profile}) / 'antigravity-cli' / 'antigravity-oauth-token'
if sys.argv[1:] == ['acp', '--login']:
    token.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    token.write_text('fixture')
elif sys.argv[1:] in (['usage', '--json'], ['acp']):
    if not token.is_file() or token.read_text() != 'fixture':
        sys.exit('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.')
    print(json.dumps({'status': 'SUCCESS', 'command': {'name': 'usage', 'data': {'groups': []}}}))
else:
    sys.exit(2)
`,
        { mode: 0o700 },
      );
      assertEquals(await run(agyArgv("probe", home)), "signed-out");
      await run(agyArgv("login", home));
      assertEquals(await run(agyArgv("probe", home)), "signed-in");
      await run(acpArgv(home));
      const directory =
        `${home}/.otk-antigravity/profile/.gemini/antigravity-cli`;
      const token = `${directory}/antigravity-oauth-token`;
      const conversation = `${directory}/conversation.json`;
      await Deno.writeTextFile(conversation, "conversation");
      await run(agyArgv("logout", home));
      assertEquals(await Deno.readTextFile(conversation), "conversation");
      await assertRejects(() => Deno.lstat(token), Deno.errors.NotFound);
      assertEquals(await run(agyArgv("probe", home)), "signed-out");
      await run(agyArgv("logout", home));
      await assertRejects(
        () => Deno.stat(`${home}/.gemini`),
        Deno.errors.NotFound,
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  });
}

Deno.test("Antigravity logout leaves unsafe credential entries and directories untouched", async () => {
  const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  try {
    const profile = `${home}/.otk-antigravity/profile`;
    const directory = `${profile}/.gemini/antigravity-cli`;
    const token = `${directory}/antigravity-oauth-token`;
    const other = `${home}/other`;
    await Deno.writeTextFile(other, "fixture");
    const [program, flag, helper, ...args] = agyArgv("logout", home);
    const logout = new Deno.Command(program, {
      args: [flag, helper, ...args],
      clearEnv: true,
      env: { PATH: "/usr/bin:/bin" },
    });
    assertEquals((await logout.output()).code, 0);
    await assertRejects(() => Deno.lstat(profile), Deno.errors.NotFound);
    await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
    await Deno.symlink(other, token);
    assertEquals((await logout.output()).code, 1);
    assert((await Deno.lstat(token)).isSymlink);
    assertEquals(await Deno.readTextFile(other), "fixture");
    await Deno.remove(token);
    await Deno.mkdir(token, { mode: 0o700 });
    assertEquals((await logout.output()).code, 1);
    assert((await Deno.lstat(token)).isDirectory);
    await Deno.remove(token);
    await Deno.writeTextFile(token, "fixture", { mode: 0o600 });
    // Use the real file with a different reported UID; this test needs no root.
    const unowned = await new Deno.Command(program, {
      args: [
        flag,
        `
import os, sys
from types import SimpleNamespace
from unittest.mock import patch

lstat = os.lstat
def foreign_owner(path, *, dir_fd=None):
    info = lstat(path, dir_fd=dir_fd)
    return SimpleNamespace(st_mode=info.st_mode, st_uid=os.getuid() + 1)

helper = sys.argv.pop(1)
with patch.object(os, 'lstat', foreign_owner):
    exec(helper)
`,
        helper,
        ...args,
      ],
    }).output();
    assertEquals(unowned.code, 1);
    assertEquals(unowned.stderr.byteLength, 0);
    assertEquals(await Deno.readTextFile(token), "fixture");
    await Deno.chmod(directory, 0o777);
    assertEquals((await logout.output()).code, 1);
    assertEquals(await Deno.readTextFile(token), "fixture");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Antigravity probe has no artificial timeout and cleans up child and scratch dir on SIGTERM", async function testProbeSigtermCleanup() {
  const home = await Deno.makeTempDir({
    dir: Deno.env.get("TMPDIR"),
    prefix: "agy-sigterm-",
  });
  try {
    const [command, flag, script, ...rest] = agyArgv("probe", home);
    assertEquals([command, flag, ...rest], ["python3", "-c", "probe", home]);
    assertEquals(script.includes("timeout="), false);

    const marker = `${home}/child.pid`;
    await Deno.writeTextFile(
      `${home}/agy`,
      `#!/usr/bin/python3
import os, signal
tmp = ${JSON.stringify(`${marker}.tmp`)}
with open(tmp, 'w') as fh:
    fh.write(str(os.getpid()))
os.replace(tmp, ${JSON.stringify(marker)})
signal.pause()
`,
      { mode: 0o700 },
    );

    const watcher = Deno.watchFs(home);
    const child = new Deno.Command(command, {
      args: [flag, script, ...rest],
      clearEnv: true,
      env: { PATH: `${home}:/usr/bin:/bin`, HOME: home },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();

    let childPid: number | undefined;
    try {
      for await (const _event of watcher) {
        try {
          childPid = Number((await Deno.readTextFile(marker)).trim());
          break;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
      }
    } finally {
      watcher.close();
    }
    assert(childPid !== undefined && Number.isInteger(childPid));

    child.kill("SIGTERM");
    const output = await child.output();
    assertEquals(output.code, 143);

    const remaining: string[] = [];
    for await (const entry of Deno.readDir(`${home}/.otk-antigravity`)) {
      if (entry.name.startsWith("probe-")) remaining.push(entry.name);
    }
    assertEquals(remaining, []);
    const probeDead = await new Deno.Command("python3", {
      args: [
        "-c",
        "import os, sys\ntry:\n os.kill(int(sys.argv[1]), 0)\nexcept ProcessLookupError:\n sys.exit(0)\nsys.exit(1)\n",
        String(childPid),
      ],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    assert(probeDead.success);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
