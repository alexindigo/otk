// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { renderGitSshAuthWrapper } from "../ssh-auth-wrapper.ts";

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
