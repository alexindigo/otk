// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Call, Process } from "@otk/contract";
import { parseJson } from "@otk/json";
import {
  acpArgv,
  agyArgv,
  checkDependencies,
  modelsArgv,
  modelsProbeFailure,
} from "../profile.ts";

Deno.test("model probe diagnostics accept only safe helper summaries", () => {
  for (
    const safe of [
      "Antigravity models probe failed (exit 1): authentication required.",
      "Antigravity models probe failed (exit 1): no available models returned before timeout.",
      "Antigravity models probe failed (exit 1): network request failed.",
      "Antigravity models probe failed (exit 1): native command failed.",
    ]
  ) {
    assertEquals(modelsProbeFailure(`private token\n${safe}\nsecret`), safe);
  }
  for (
    const stderr of [
      "",
      "Bearer private-token",
      "/private/home/.gemini/token",
      "Antigravity models probe failed (exit 1): secret.",
    ]
  ) {
    assertEquals(
      modelsProbeFailure(stderr),
      "Antigravity models probe returned no usable model choices.",
    );
  }
});

Deno.test("model probe failures summarize native stderr without exposing private output", async () => {
  const home = await Deno.makeTempDir({
    dir: Deno.env.get("TMPDIR"),
    prefix: "agy-model-failure-",
  });
  try {
    for (
      const [native, reason] of [
        ["Sign in required: private-token", "authentication required"],
        [
          "Fetching available models...\nError: timed out waiting for available models",
          "no available models returned before timeout",
        ],
        ["Connection timeout: private-token", "network request failed"],
        ["Unexpected: private-token", "native command failed"],
      ]
    ) {
      await Deno.writeTextFile(
        `${home}/agy`,
        `#!/usr/bin/python3
import sys
print('partial\\tPrivate model output')
sys.exit(${JSON.stringify(native)})
`,
        { mode: 0o700 },
      );
      const [command, ...args] = modelsArgv(home);
      const output = await new Deno.Command(command, {
        args,
        clearEnv: true,
        env: { PATH: `${home}:/usr/bin:/bin` },
      }).output();
      assertEquals(output.code, 1);
      assertEquals(output.stdout.byteLength, 0);
      assertEquals(
        new TextDecoder().decode(output.stderr).trim(),
        `Antigravity models probe failed (exit 1): ${reason}.`,
      );
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

const network = {
  SSL_CERT_FILE: "/test/network/ca.pem",
  SSL_CERT_DIR: "/test/network/certs",
  HTTP_PROXY: "http://upper-http.test",
  HTTPS_PROXY: "http://upper-https.test",
  NO_PROXY: "upper-no.test",
  http_proxy: "http://lower-http.test",
  https_proxy: "http://lower-https.test",
  no_proxy: "lower-no.test",
};
const ssh = "192.0.2.1 53421 192.0.2.2 22";

Deno.test("ACP launch uses the owned profile and passes only approved network settings", async function testPrivateProfileLaunch() {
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
        ...network,
      },
    });
    const output = await launch.output();
    assert(output.success, new TextDecoder().decode(output.stderr));
    const [nativeArgs, env] = parseJson<[string[], Record<string, string>]>(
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
      ...network,
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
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

Deno.test("ACP launch passes CONTAINER_HOST through only when set", async function testContainerHostPassthrough() {
  const home = await Deno.makeTempDir({
    dir: Deno.env.get("TMPDIR"),
    prefix: "agy-container-host-",
  });
  try {
    await Deno.writeTextFile(
      `${home}/agy`,
      '#!/usr/bin/python3\nimport json, os\nprint(json.dumps(os.environ.get("CONTAINER_HOST")))\n',
      { mode: 0o700 },
    );
    const [command, ...args] = acpArgv(home);
    const path = `${home}:/usr/bin:/bin`;
    const socket = "unix:///run/user/1000/podman/podman.sock";
    for (const containerHost of [null, socket]) {
      const output = await new Deno.Command(command, {
        args,
        clearEnv: true,
        env: containerHost === null
          ? { PATH: path }
          : { PATH: path, CONTAINER_HOST: containerHost },
      }).output();
      assert(output.success, new TextDecoder().decode(output.stderr));
      assertEquals(
        parseJson(new TextDecoder().decode(output.stdout)),
        containerHost,
      );
    }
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
  Deno.test(`Antigravity probe, models, and ACP see credentials written via ${location}`, async function testLoginAndReads() {
    const home = await Deno.makeTempDir({
      dir: Deno.env.get("TMPDIR"),
      prefix: "agy-signin-",
    });
    function execute([program, ...args]: readonly [string, ...string[]]) {
      return new Deno.Command(program, {
        args,
        clearEnv: true,
        env: {
          PATH: `${home}:/usr/bin:/bin`,
          HOME: home,
          ...network,
          SSH_CONNECTION: ssh,
        },
      }).output();
    }
    const decoder = new TextDecoder();
    async function run(argv: readonly [string, ...string[]]) {
      const output = await execute(argv);
      assert(output.success, decoder.decode(output.stderr));
      return decoder.decode(output.stdout).trim();
    }
    try {
      await Deno.writeTextFile(
        `${home}/agy`,
        `#!/usr/bin/python3
import json, os, pathlib, sys

network = json.loads(${
          JSON.stringify(JSON.stringify({ ...network, SSH_CONNECTION: ssh }))
        })
assert all(os.environ.get(key) == value for key, value in network.items())
token = (${profile}) / 'antigravity-cli' / 'antigravity-oauth-token'
if sys.argv[1:] == ['acp', '--login']:
    token.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    token.write_text('fixture')
elif sys.argv[1:] == ['models']:
    assert os.environ['AGY_ACP_FORCE_FILE_STORAGE'] == '1'
    assert os.environ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'] == 'true'
    assert os.environ['AGY_CLI_DISABLE_AUTO_UPDATE'] == 'true'
    assert sys.stdin.read() == ''
    scratch = pathlib.Path.home()
    assert scratch == pathlib.Path.cwd() == pathlib.Path(os.environ['TMPDIR'])
    assert scratch.name.startswith('models-')
    if not token.is_file():
        print('partial\\tPartial stdout')
        sys.exit('Sign in required')
    assert token.read_text() == 'fixture'
    assert token.stat().st_mode & 0o777 == 0o400
    token.chmod(0o600)
    token.write_text('changed scratch credential')
    print('gemini-4-neon-high\\tGemini 4 Neon (High)')
    print('orchestrator\\tOrchestrator (Neon)')
    print('Loading models...', file=sys.stderr)
elif sys.argv[1:] in (['usage', '--json'], ['acp']):
    if not token.is_file():
        sys.exit('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.')
    print(json.dumps({'status': 'SUCCESS', 'command': {'name': 'usage', 'data': {'groups': []}}}))
else:
    sys.exit(2)
`,
        { mode: 0o700 },
      );
      assertEquals(await run(agyArgv("probe", home)), "signed-out");
      const signedOut = await execute(modelsArgv(home));
      assertEquals(signedOut.code, 1);
      assertEquals(signedOut.stdout.byteLength, 0);
      assertEquals(
        decoder.decode(signedOut.stderr).trim(),
        "Antigravity models probe failed (exit 1): authentication required.",
      );
      await assertRejects(
        () => Deno.stat(`${home}/.otk-antigravity/profile`),
        Deno.errors.NotFound,
      );
      await run(agyArgv("login", home));
      const models = await execute(modelsArgv(home));
      assert(models.success);
      assertEquals(
        decoder.decode(models.stdout),
        "gemini-4-neon-high\tGemini 4 Neon (High)\norchestrator\tOrchestrator (Neon)\n",
      );
      assertEquals(models.stderr.byteLength, 0);
      assertEquals(
        await Deno.readTextFile(
          `${home}/.otk-antigravity/profile/.gemini/antigravity-cli/antigravity-oauth-token`,
        ),
        "fixture",
      );
      assertEquals(await run(agyArgv("probe", home)), "signed-in");
      await run(acpArgv(home));
      const directory =
        `${home}/.otk-antigravity/profile/.gemini/antigravity-cli`;
      const token = `${directory}/antigravity-oauth-token`;
      await Deno.writeTextFile(
        token,
        JSON.stringify({
          id_token_email: " user@example.test ",
          access_token: "private",
        }),
      );
      assertEquals(parseJson(await run(agyArgv("probe", home))), {
        state: "signed-in",
        email: "user@example.test",
      });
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

for (const action of ["probe", "models"] as const) {
  Deno.test(`Antigravity ${action} has no artificial timeout and cleans up child and scratch dir on SIGTERM`, async function testSigtermCleanup() {
    const home = await Deno.makeTempDir({
      dir: Deno.env.get("TMPDIR"),
      prefix: "agy-sigterm-",
    });
    try {
      const [command, flag, script, ...rest] = action === "probe"
        ? agyArgv(action, home)
        : modelsArgv(home);
      assertEquals([command, flag, ...rest], ["python3", "-c", action, home]);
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
        if (entry.name.startsWith(`${action}-`)) remaining.push(entry.name);
      }
      assertEquals(remaining, []);
      const nativeDead = await new Deno.Command("python3", {
        args: [
          "-c",
          "import os, sys\ntry:\n os.kill(int(sys.argv[1]), 0)\nexcept ProcessLookupError:\n sys.exit(0)\nsys.exit(1)\n",
          String(childPid),
        ],
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assert(nativeDead.success);
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  });
}
