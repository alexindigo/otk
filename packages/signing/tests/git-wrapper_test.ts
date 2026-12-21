// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { renderGitSigningWrapper } from "../git-wrapper.ts";
import { fingerprint } from "../keys.ts";
import { concat, sshString } from "../wire.ts";

Deno.test("wrapper delegates Git verification verbs and rejects unrecognized operations", async () => {
  const root = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  try {
    await Deno.writeTextFile(
      join(root, "wrapper"),
      renderGitSigningWrapper("host"),
    );
    await Deno.writeTextFile(
      join(root, "ssh-keygen"),
      "#!/bin/sh\nprintf '%s\\n' \"$@\"\n",
      { mode: 0o700 },
    );
    const run = function command(...args: string[]) {
      return new Deno.Command("/bin/sh", {
        args: [join(root, "wrapper"), ...args],
        env: { HOME: root, PATH: root, TMPDIR: root },
        clearEnv: true,
      }).output();
    };
    for (const verb of ["verify", "find-principals", "check-novalidate"]) {
      const out = await run("-Y", verb, "-n", "git");
      assertEquals(out.code, 0);
      assertEquals(
        new TextDecoder().decode(out.stdout),
        `-Y\n${verb}\n-n\ngit\n`,
      );
    }
    assertEquals((await run("-t", "ed25519")).code, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("container wrapper forwards missing host .pub user.signingKey path to broker", async () => {
  const root = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const containerHome = join(root, "container-home");
  const socketDir = join(containerHome, ".local/share/otk-signing");
  const repo = join(root, "repo");
  const wrapperPath = join(root, "git-ssh-sign");
  const missingHostKey = join(root, "host-home/.ssh/alexindigo.pub");
  const text = new TextEncoder();
  const keyBlob = concat(
    sshString(text.encode("ssh-ed25519")),
    sshString(new Uint8Array(32).fill(7)),
  );
  const pubLine = `ssh-ed25519 ${encodeBase64(keyBlob)} fixture@host`;
  const expectedFp = await fingerprint(keyBlob);
  const localPub = join(containerHome, "local.pub");
  const seen: URL[] = [];
  const abort = new AbortController();
  let server: Deno.HttpServer<Deno.UnixAddr> | undefined;
  try {
    await Deno.mkdir(socketDir, { recursive: true });
    await Deno.mkdir(repo, { recursive: true });
    await Deno.writeTextFile(
      wrapperPath,
      renderGitSigningWrapper("container"),
      {
        mode: 0o700,
      },
    );
    await Deno.writeTextFile(localPub, `${pubLine}\n`);
    const git = async (...args: string[]) => {
      const out = await new Deno.Command("git", {
        args: ["-C", repo, ...args],
        env: {
          PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
          HOME: containerHome,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        clearEnv: true,
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    };
    await git("init", "-q");
    server = Deno.serve({
      transport: "unix",
      path: join(socketDir, "b-0123456789"),
      signal: abort.signal,
      onListen() {},
    }, function handle(request) {
      const url = new URL(request.url);
      if (url.pathname === "/ready") return new Response("otk-signing-v1\n");
      seen.push(url);
      return new Response(`key\n${pubLine}\n`);
    });
    const runWrapper = () =>
      new Deno.Command("/bin/sh", {
        args: [wrapperPath, "--default-key"],
        cwd: repo,
        env: {
          HOME: containerHome,
          PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
          TMPDIR: root,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        clearEnv: true,
      }).output();

    // 1. Unset user.signingKey -> fingerprint=default
    const unset = await runWrapper();
    assertEquals(unset.code, 0, new TextDecoder().decode(unset.stderr));
    assertEquals(seen.at(-1)?.searchParams.get("fingerprint"), "default");
    assertEquals(seen.at(-1)?.searchParams.get("keyPath"), null);

    // 2. Existing local .pub -> fingerprint=SHA256:...
    await git("config", "user.signingKey", localPub);
    const local = await runWrapper();
    assertEquals(local.code, 0, new TextDecoder().decode(local.stderr));
    assertEquals(seen.at(-1)?.searchParams.get("fingerprint"), expectedFp);
    assertEquals(seen.at(-1)?.searchParams.get("keyPath"), null);

    // 3. Missing host .pub path inside container -> forwarded as keyPath
    await git("config", "user.signingKey", missingHostKey);
    const missing = await runWrapper();
    assertEquals(missing.code, 0, new TextDecoder().decode(missing.stderr));
    assertEquals(
      new TextDecoder().decode(missing.stdout),
      `key::${pubLine}\n`,
    );
    assertEquals(seen.at(-1)?.searchParams.get("keyPath"), missingHostKey);
    assertEquals(seen.at(-1)?.searchParams.get("fingerprint"), null);
  } finally {
    abort.abort();
    await server?.finished;
    await Deno.remove(root, { recursive: true });
  }
});
