// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  renderContainerSshShim,
  renderGitSshAuthWrapper,
} from "../ssh-auth-wrapper.ts";

Deno.test("SSH auth wrapper handles Git's variant probe, safe options, broker errors, and cleanup", async () => {
  const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const wrapper = join(home, "git-ssh-auth");
  const capture = join(home, "capture");
  const scratch = join(home, "auth scratch");
  const socketDir = join(home, ".local/share/otk-signing");
  const abort = new AbortController();
  const requests: { host: string; port: string | null }[] = [];
  const cwd = await Deno.realPath(home);
  let server: Deno.HttpServer<Deno.UnixAddr> | undefined;
  function run(...args: string[]) {
    return new Deno.Command(wrapper, {
      cwd,
      env: { HOME: home, TMPDIR: scratch, CAPTURE: capture },
      args,
      stdout: "piped",
      stderr: "piped",
    }).output();
  }
  try {
    await Deno.mkdir(scratch);
    const fixtureSsh = join(home, "test-ssh");
    await Deno.writeTextFile(
      fixtureSsh,
      `#!/bin/sh
printf '%s\\n' "$@" > "$CAPTURE"
if [ "\${1-}" = -G ]; then exit 0; fi
for arg do
  case "$arg" in
    IdentityFile=*)
      key=\${arg#IdentityFile=}
      key=\${key#\\"}
      key=\${key%\\"}
      [ "$(cat -- "$key")" = 'ssh-ed25519 AAAA' ] || exit 9
      [ "$(stat -c '%a' -- "$key")" = 600 ] || exit 8 ;;
  esac
done
exit 23
`,
      { mode: 0o700 },
    );
    await Deno.writeTextFile(
      wrapper,
      renderGitSshAuthWrapper("container").replaceAll(
        "/usr/bin/ssh",
        fixtureSsh,
      ),
      { mode: 0o700 },
    );
    assertEquals((await run("-G", "--", "aur@probe")).code, 0);
    assertEquals(await Deno.readTextFile(capture), "-G\n--\naur@probe\n");
    assertEquals((await run("-o", "ProxyCommand=false", "aur@probe")).code, 1);

    await Deno.mkdir(socketDir, { recursive: true });
    server = Deno.serve({
      transport: "unix",
      path: join(socketDir, "b-1234567890"),
      signal: abort.signal,
      onListen() {},
    }, (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/ready") return new Response("otk-signing-v1\n");
      assertEquals(url.pathname, "/ssh-auth");
      assertEquals(url.searchParams.get("cwd"), cwd);
      const host = url.searchParams.get("host")!;
      const port = url.searchParams.get("port");
      requests.push({ host, port });
      return new Response(
        host === "forbidden"
          ? "error\nkey not allowed\n"
          : `auth\na-1234567890\nexample.test\nresolved\n${
            port === null ? 2200 : Number(port)
          }\nssh-ed25519 AAAA\n`,
      );
    });
    const denied = await run("forbidden", "git-upload-pack 'repo.git'");
    assertEquals(denied.code, 1);
    assertMatch(new TextDecoder().decode(denied.stderr), /key not allowed/);
    assertEquals(
      (await run(
        "-o",
        "SendEnv=GIT_PROTOCOL",
        "-v",
        "-p",
        "02222",
        "--",
        "aur@alias",
        "git-upload-pack 'a b.git'",
        "-G",
      )).code,
      23,
    );
    const args = (await Deno.readTextFile(capture)).trimEnd().split("\n");
    const publicFile = args.find((arg) => arg.startsWith("IdentityFile="))!
      .slice("IdentityFile=".length).replace(/^"|"$/g, "");
    await assertRejects(() => Deno.lstat(publicFile), Deno.errors.NotFound);
    assertEquals(args.includes("IdentitiesOnly=yes"), true);
    assertEquals(
      args.includes(`IdentityAgent=${socketDir}/a-1234567890`),
      true,
    );
    assertEquals(args.includes("StrictHostKeyChecking=accept-new"), true);
    assertEquals(args.slice(args.indexOf("-p"), args.indexOf("-p") + 2), [
      "-p",
      "2222",
    ]);
    assertEquals(args.slice(-3), [
      "resolved@example.test",
      "git-upload-pack 'a b.git'",
      "-G",
    ]);
    assertEquals((await run("aur@alias", "help")).code, 23);
    const defaultArgs = (await Deno.readTextFile(capture)).trimEnd().split(
      "\n",
    );
    assertEquals(defaultArgs[defaultArgs.indexOf("-p") + 1], "2200");
    assertEquals(requests, [
      { host: "forbidden", port: null },
      { host: "aur@alias", port: "02222" },
      { host: "aur@alias", port: null },
    ]);
  } finally {
    abort.abort();
    await server?.finished;
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("renderContainerSshShim produces valid POSIX sh syntax", async () => {
  const dir = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const script = join(dir, "otk-ssh");
  try {
    await Deno.writeTextFile(script, renderContainerSshShim(), { mode: 0o700 });
    const check = await new Deno.Command("/bin/sh", {
      args: ["-n", script],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(check.code, 0, new TextDecoder().decode(check.stderr));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container SSH shim authenticates broker-managed hosts and falls back verbatim on passthrough or decline", async () => {
  const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const shim = join(home, "ssh");
  const capture = join(home, "capture");
  const scratch = join(home, "ssh scratch");
  const socketDir = join(home, ".local/share/otk-signing");
  const abort = new AbortController();
  const requests: { host: string; port: string | null }[] = [];
  const cwd = await Deno.realPath(home);
  let server: Deno.HttpServer<Deno.UnixAddr> | undefined;
  function run(args: string[], envOverrides: Record<string, string> = {}) {
    return new Deno.Command(shim, {
      cwd,
      env: {
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
        HOME: home,
        TMPDIR: scratch,
        CAPTURE: capture,
        ...envOverrides,
      },
      clearEnv: true,
      args,
      stdout: "piped",
      stderr: "piped",
    }).output();
  }
  async function capturedArgs(): Promise<string[]> {
    const raw = await Deno.readTextFile(capture);
    if (raw === "") return [];
    const parts = raw.split("\0");
    if (parts.at(-1) === "") parts.pop();
    return parts;
  }
  try {
    await Deno.mkdir(scratch);
    const fixtureSsh = join(home, "test-ssh");
    await Deno.writeTextFile(
      fixtureSsh,
      `#!/bin/sh
: > "$CAPTURE"
for arg do
  printf '%s\\0' "$arg" >> "$CAPTURE"
done
brokered=0
for arg do
  case "$arg" in
    IdentityAgent=*otk-signing*) brokered=1 ;;
  esac
done
if [ "$brokered" -eq 1 ]; then
  for arg do
    case "$arg" in
      IdentityFile=*)
        key=\${arg#IdentityFile=}
        key=\${key#\\"}
        key=\${key%\\"}
        [ "$(cat -- "$key")" = 'ssh-ed25519 AAAA' ] || exit 9
        [ "$(stat -c '%a' -- "$key")" = 600 ] || exit 8 ;;
    esac
  done
  exit 23
fi
exit 17
`,
      { mode: 0o700 },
    );
    await Deno.writeTextFile(
      shim,
      renderContainerSshShim().replaceAll("/usr/bin/ssh", fixtureSsh),
      { mode: 0o700 },
    );

    // 1. Broker absent -> verbatim fallback with zero stderr noise.
    const noBroker = await run(["-T", "aur@aur.archlinux.org", "help"]);
    assertEquals(noBroker.code, 17);
    assertEquals(new TextDecoder().decode(noBroker.stderr), "");
    assertEquals(await capturedArgs(), [
      "-T",
      "aur@aur.archlinux.org",
      "help",
    ]);

    // 2. HOME unset -> verbatim fallback with zero stderr noise.
    const noHome = await new Deno.Command(shim, {
      cwd,
      env: {
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
        TMPDIR: scratch,
        CAPTURE: capture,
      },
      clearEnv: true,
      args: ["aur@aur.archlinux.org", "list-repos"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(noHome.code, 17);
    assertEquals(new TextDecoder().decode(noHome.stderr), "");
    assertEquals(await capturedArgs(), [
      "aur@aur.archlinux.org",
      "list-repos",
    ]);

    // Start live broker socket.
    await Deno.mkdir(socketDir, { recursive: true });
    server = Deno.serve({
      transport: "unix",
      path: join(socketDir, "b-1234567890"),
      signal: abort.signal,
      onListen() {},
    }, (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/ready") return new Response("otk-signing-v1\n");
      assertEquals(url.pathname, "/ssh-auth");
      assertEquals(url.searchParams.get("cwd"), cwd);
      const host = url.searchParams.get("host")!;
      const port = url.searchParams.get("port");
      requests.push({ host, port });
      return new Response(
        host === "unmanaged.example"
          ? "error\nkey not allowed\n"
          : `auth\na-1234567890\naur.archlinux.org\naur\n${
            port === null ? 2222 : Number(port)
          }\nssh-ed25519 AAAA\n`,
      );
    });

    // 3. Explicit -i/-F/-G/-V/-L/-J/-N/unsupported -o/empty argv pass through verbatim without hitting broker.
    for (
      const passthroughArgs of [
        [
          "-i",
          "/path/to/id_vm-agent",
          "-F",
          "/dev/null",
          "tester@192.168.122.10",
          "uname -a",
        ],
        ["-T", "-i", "/tmp/key with space", "aur@aur.archlinux.org"],
        ["-F", "/dev/null", "-o", "HostKeyAlias=vm", "tester@10.0.0.2"],
        ["-G", "--", "aur@aur.archlinux.org"],
        ["-V"],
        ["-L", "8080:127.0.0.1:80", "aur@aur.archlinux.org"],
        ["-J", "jump.example", "target.example"],
        ["-N", "aur@aur.archlinux.org"],
        ["-o", "ProxyCommand=false", "aur@aur.archlinux.org"],
        ["-o", "IdentityFile=/home/user/.ssh/id_vm", "tester@10.0.0.2"],
        ["-o", "StrictHostKeyChecking=yes", "aur@aur.archlinux.org"],
        ["--"],
        [],
        ["-i", "/key", "host", "", "arg with spaces"],
        // Agent forwarding (-A / -qA) falls back verbatim.
        ["-A", "aur@aur.archlinux.org"],
        ["-qA", "aur@aur.archlinux.org", "help"],
        // Post-destination options without -- fall back verbatim instead of becoming a remote command.
        ["aur@aur.archlinux.org", "-p", "2222"],
        ["aur@aur.archlinux.org", "-T", "help"],
        ["aur@aur.archlinux.org", "--", "-p", "2222"],
        // Repeated -p / -l still validate later values and fall back on invalid input.
        ["-p", "2200", "-p", "notaport", "aur@aur.archlinux.org"],
        ["-p2200", "-p0", "aur@aur.archlinux.org"],
        ["-l", "first", "-l", "-bad", "aur.archlinux.org"],
        ["-lfirst", "-l", "", "aur.archlinux.org"],
        // ssh:// URI destinations fall back verbatim without rewriting.
        ["-l", "aur", "ssh://other@aur.archlinux.org"],
        ["-l", "aur", "other@"],
      ]
    ) {
      const result = await run(passthroughArgs);
      assertEquals(result.code, 17, JSON.stringify(passthroughArgs));
      assertEquals(new TextDecoder().decode(result.stderr), "");
      assertEquals(await capturedArgs(), passthroughArgs);
    }
    assertEquals(requests, []);

    // 4. Broker declines non-brokered host -> verbatim fallback with exact argv preserved.
    const declinedArgs = [
      "-T",
      "-o",
      "BatchMode=yes",
      "unmanaged.example",
      "echo",
      "hello world",
      "",
    ];
    const declined = await run(declinedArgs);
    assertEquals(declined.code, 17);
    assertEquals(new TextDecoder().decode(declined.stderr), "");
    assertEquals(await capturedArgs(), declinedArgs);

    // 5. Ordinary brokered commands: -T, -l, -p, safe -o, combined flags, remote commands.
    const testAuth = await run(["-T", "aur@aur.archlinux.org"]);
    assertEquals(testAuth.code, 23);
    const testAuthArgs = await capturedArgs();
    const pub1 = testAuthArgs.find((arg) => arg.startsWith("IdentityFile="))!
      .slice("IdentityFile=".length).replace(/^"|"$/g, "");
    await assertRejects(() => Deno.lstat(pub1), Deno.errors.NotFound);
    assertEquals(testAuthArgs.includes("IdentitiesOnly=yes"), true);
    assertEquals(
      testAuthArgs.includes(`IdentityAgent=${socketDir}/a-1234567890`),
      true,
    );
    assertEquals(testAuthArgs.slice(-3), ["-T", "--", "aur@aur.archlinux.org"]);

    const withLogin = await run([
      "-qT",
      "-l",
      "aur",
      "-o",
      "ConnectTimeout=10",
      "aur.archlinux.org",
      "list-repos",
    ]);
    assertEquals(withLogin.code, 23);
    const withLoginArgs = await capturedArgs();
    assertEquals(withLoginArgs.slice(-6), [
      "-qT",
      "-o",
      "ConnectTimeout=10",
      "--",
      "aur@aur.archlinux.org",
      "list-repos",
    ]);

    const withPortAndCmd = await run([
      "-p",
      "02200",
      "-o",
      "BatchMode=yes",
      "--",
      "aur-atmosphera",
      "adopt",
      "my pkg",
      "-i",
    ]);
    assertEquals(withPortAndCmd.code, 23);
    const withPortArgs = await capturedArgs();
    assertEquals(
      withPortArgs.slice(
        withPortArgs.indexOf("-p"),
        withPortArgs.indexOf("-p") + 2,
      ),
      ["-p", "2200"],
    );
    assertEquals(withPortArgs.slice(-7), [
      "-o",
      "BatchMode=yes",
      "--",
      "aur@aur.archlinux.org",
      "adopt",
      "my pkg",
      "-i",
    ]);

    // 6. OpenSSH ssh.c semantics: -a stays brokered, -- permits dash-prefixed remote commands,
    // first -p / -l wins, and -l overrides user@host.
    const disableAgentForward = await run([
      "-qa",
      "aur@aur.archlinux.org",
      "help",
    ]);
    assertEquals(disableAgentForward.code, 23);
    assertEquals((await capturedArgs()).slice(-4), [
      "-qa",
      "--",
      "aur@aur.archlinux.org",
      "help",
    ]);

    const afterEndOpts = await run([
      "--",
      "aur@aur.archlinux.org",
      "-p",
      "2222",
    ]);
    assertEquals(afterEndOpts.code, 23);
    assertEquals((await capturedArgs()).slice(-4), [
      "--",
      "aur@aur.archlinux.org",
      "-p",
      "2222",
    ]);

    const cmdWithFlag = await run([
      "aur@aur.archlinux.org",
      "cmd",
      "-p",
      "2222",
    ]);
    assertEquals(cmdWithFlag.code, 23);
    assertEquals((await capturedArgs()).slice(-5), [
      "--",
      "aur@aur.archlinux.org",
      "cmd",
      "-p",
      "2222",
    ]);

    const repeatedPort = await run([
      "-p",
      "2200",
      "-p",
      "2222",
      "aur@aur.archlinux.org",
    ]);
    assertEquals(repeatedPort.code, 23);
    const repeatedPortArgs = await capturedArgs();
    assertEquals(
      repeatedPortArgs.slice(
        repeatedPortArgs.indexOf("-p"),
        repeatedPortArgs.indexOf("-p") + 2,
      ),
      ["-p", "2200"],
    );

    const repeatedPortAttached = await run([
      "-p2200",
      "-p2222",
      "aur@aur.archlinux.org",
    ]);
    assertEquals(repeatedPortAttached.code, 23);

    const repeatedLogin = await run([
      "-l",
      "first",
      "-l",
      "second",
      "aur.archlinux.org",
    ]);
    assertEquals(repeatedLogin.code, 23);

    const repeatedLoginAttached = await run([
      "-lfirst",
      "-lsecond",
      "aur.archlinux.org",
    ]);
    assertEquals(repeatedLoginAttached.code, 23);

    const loginPrecedence = await run([
      "-l",
      "aur",
      "other@aur.archlinux.org",
      "list-repos",
    ]);
    assertEquals(loginPrecedence.code, 23);
    assertEquals((await capturedArgs()).slice(-3), [
      "--",
      "aur@aur.archlinux.org",
      "list-repos",
    ]);

    const repeatedLoginPrecedence = await run([
      "-l",
      "first",
      "-l",
      "second",
      "other@aur.archlinux.org",
    ]);
    assertEquals(repeatedLoginPrecedence.code, 23);

    assertEquals(requests, [
      { host: "unmanaged.example", port: null },
      { host: "aur@aur.archlinux.org", port: null },
      { host: "aur@aur.archlinux.org", port: null },
      { host: "aur-atmosphera", port: "02200" },
      { host: "aur@aur.archlinux.org", port: null },
      { host: "aur@aur.archlinux.org", port: null },
      { host: "aur@aur.archlinux.org", port: null },
      { host: "aur@aur.archlinux.org", port: "2200" },
      { host: "aur@aur.archlinux.org", port: "2200" },
      { host: "first@aur.archlinux.org", port: null },
      { host: "first@aur.archlinux.org", port: null },
      { host: "aur@aur.archlinux.org", port: null },
      { host: "first@aur.archlinux.org", port: null },
    ]);
  } finally {
    abort.abort();
    await server?.finished;
    await Deno.remove(home, { recursive: true });
  }
});
