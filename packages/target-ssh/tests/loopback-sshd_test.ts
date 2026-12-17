// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { createHash } from "node:crypto";
import type { TargetRecord } from "@otk/target-contract";
import { KnownHostsStore } from "@otk/target-ssh-core";
import { createSshTargetProvider } from "../mod.ts";

const dec = new TextDecoder();

async function findExecutable(
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const path of candidates) {
    try {
      const info = await Deno.stat(path);
      if (info.isFile) return path;
    } catch {
      // try next
    }
  }
  const which = await new Deno.Command("which", {
    args: [candidates[0].split("/").at(-1)!],
    stdout: "piped",
    stderr: "null",
  }).output().catch(() => undefined);
  if (which?.code === 0) {
    const found = dec.decode(which.stdout).trim();
    if (found) return found;
  }
  return undefined;
}

function reserveLoopbackPort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

async function waitForPort(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const conn = await Deno.connect({ hostname: "127.0.0.1", port });
      conn.close();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  throw new Error(`sshd did not start listening on 127.0.0.1:${port}`);
}

async function currentUsername(): Promise<string> {
  const out = await new Deno.Command("id", {
    args: ["-un"],
    stdout: "piped",
    stderr: "null",
  }).output();
  assertEquals(out.code, 0);
  return dec.decode(out.stdout).trim();
}

async function runKeygen(args: string[]): Promise<void> {
  const out = await new Deno.Command("ssh-keygen", {
    args,
    stdout: "null",
    stderr: "piped",
  }).output();
  if (out.code !== 0) {
    throw new Error(`ssh-keygen failed: ${dec.decode(out.stderr)}`);
  }
}

async function createTarBytes(sourceDir: string): Promise<Uint8Array> {
  const out = await new Deno.Command("tar", {
    args: ["-cf", "-", "-C", sourceDir, "."],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (out.code !== 0) {
    throw new Error(`tar failed: ${dec.decode(out.stderr)}`);
  }
  return out.stdout;
}

const sshdPath = await findExecutable([
  "/usr/sbin/sshd",
  "/sbin/sshd",
  "/usr/bin/sshd",
]);

Deno.test({
  name:
    "SshTargetProvider loopback OpenSSH integration: status, exec, sync, pull SHA-256, and closed-port stopped probe",
  ignore: !sshdPath,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: "otk-target-ssh-loopback-" });
    let sshd: Deno.ChildProcess | undefined;
    try {
      const user = await currentUsername();
      const port = reserveLoopbackPort();
      const closedPort = reserveLoopbackPort();
      const hostKey = join(root, "ssh_host_ed25519_key");
      const clientKey = join(root, "client_ed25519");
      const authKeys = join(root, "authorized_keys");
      const sshdConfig = join(root, "sshd_config");
      const workspace = join(root, "workspace");
      const stateDir = join(root, "state");
      const syncSource = join(root, "sync-src");

      await Deno.mkdir(workspace, { recursive: true, mode: 0o700 });
      await Deno.mkdir(stateDir, { recursive: true, mode: 0o700 });
      await Deno.mkdir(syncSource, { recursive: true, mode: 0o700 });
      await Deno.writeTextFile(
        join(syncSource, "hello.txt"),
        "ssh-target-loopback-ok\n",
      );

      await runKeygen(["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
      await runKeygen(["-q", "-t", "ed25519", "-N", "", "-f", clientKey]);
      await Deno.copyFile(`${clientKey}.pub`, authKeys);
      await Deno.chmod(authKeys, 0o600);
      await Deno.chmod(clientKey, 0o600);

      await Deno.writeTextFile(
        sshdConfig,
        [
          `Port ${port}`,
          "ListenAddress 127.0.0.1",
          `HostKey ${hostKey}`,
          `AuthorizedKeysFile ${authKeys}`,
          "PidFile none",
          "PubkeyAuthentication yes",
          "PasswordAuthentication no",
          "KbdInteractiveAuthentication no",
          "ChallengeResponseAuthentication no",
          "UsePAM no",
          "StrictModes no",
          "PermitRootLogin no",
          "AllowTcpForwarding no",
          "X11Forwarding no",
          "AllowAgentForwarding no",
          "Subsystem sftp internal-sftp",
          "",
        ].join("\n"),
      );

      sshd = new Deno.Command(sshdPath!, {
        args: ["-D", "-e", "-f", sshdConfig],
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).spawn();
      await waitForPort(port);

      const store = new KnownHostsStore(stateDir);
      const provider = createSshTargetProvider({ knownHostsStore: store });
      const target: TargetRecord = {
        id: "loopback-host",
        label: "Loopback SSH Host",
        provider: "ssh-target",
        mode: "static",
        config: {
          host: "127.0.0.1",
          port,
          sshUser: user,
          workspace,
          sshKeyPath: clientKey,
          platform: "linux",
        },
        capabilities: {},
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      };

      const st = await provider.status(target);
      assertEquals(st.state, "running");
      assertEquals(st.address, "127.0.0.1");
      assert(await store.hasPinned("loopback-host"));

      // Exec verifies stdout and exit code over real sshd.
      let stdout = "";
      let exitCode = -1;
      for await (
        const ev of provider.exec(target, {
          argv: ["/bin/sh", "-c", "printf 'ping:%s' \"$OTK_ECHO\""],
          env: { OTK_ECHO: "pong" },
        })
      ) {
        if (ev.t === "stdout") stdout += dec.decode(decodeBase64(ev.d));
        if (ev.t === "exit") exitCode = ev.code;
      }
      assertEquals(stdout, "ping:pong");
      assertEquals(exitCode, 0);

      // Sync + pull verifies round-trip bytes and SHA-256.
      const tarBytes = await createTarBytes(syncSource);
      const syncRes = await provider.sync(target, {
        subdir: "bundle",
        stream: new ReadableStream({
          start(c) {
            c.enqueue(tarBytes);
            c.close();
          },
        }),
      });
      assertEquals(syncRes.destination, join(workspace, "bundle"));

      const pulledChunks: Uint8Array[] = [];
      let endSha = "";
      for await (
        const ev of provider.pull(target, {
          path: join(workspace, "bundle", "hello.txt"),
        })
      ) {
        if (ev.t === "data") pulledChunks.push(decodeBase64(ev.d));
        if (ev.t === "end") endSha = ev.sha256;
      }
      const expectedText = "ssh-target-loopback-ok\n";
      assertEquals(dec.decode(pulledChunks[0]), expectedText);
      assertEquals(
        endSha,
        createHash("sha256").update(expectedText).digest("hex"),
      );

      // Closed port returns state="stopped".
      const closedTarget: TargetRecord = {
        ...target,
        id: "closed-host",
        config: {
          ...target.config,
          port: closedPort,
        },
      };
      const closedStatus = await provider.status(closedTarget);
      assertEquals(closedStatus.state, "stopped");
    } finally {
      if (sshd) {
        try {
          sshd.kill("SIGTERM");
        } catch {
          // already exited
        }
        await sshd.status.catch(() => {});
      }
      await Deno.remove(root, { recursive: true }).catch(() => {});
    }
  },
});
