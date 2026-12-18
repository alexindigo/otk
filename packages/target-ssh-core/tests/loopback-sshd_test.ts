// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { createHash } from "node:crypto";
import {
  defaultSshSpawner,
  KnownHostsStore,
  sshExec,
  sshPull,
  sshSync,
  type SshTargetConnection,
} from "../mod.ts";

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

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    await Deno.stat(`/proc/${pid}`);
    const statusText = await Deno.readTextFile(`/proc/${pid}/status`).catch(
      () => "",
    );
    // Treat zombie (Z) as dead.
    if (/^State:\s+Z/m.test(statusText)) return false;
    return true;
  } catch {
    return false;
  }
}

const sshdPath = await findExecutable([
  "/usr/sbin/sshd",
  "/sbin/sshd",
  "/usr/bin/sshd",
]);

Deno.test({
  name:
    "loopback OpenSSH integration: quoting, exit 255 vs signal vs transport error, process-group cancel, staged sync + pull SHA-256",
  ignore: !sshdPath,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: "otk-sshd-loopback-" });
    let sshd: Deno.ChildProcess | undefined;
    try {
      const user = await currentUsername();
      const port = reserveLoopbackPort();
      const hostKey = join(root, "host_ed25519");
      const clientKey = join(root, "client_ed25519");
      const authKeys = join(root, "authorized_keys");
      const sshdConfig = join(root, "sshd_config");
      const workspace = join(root, "workspace");
      const stateDir = join(root, "state");

      await Deno.mkdir(workspace, { recursive: true });
      await Deno.mkdir(stateDir, { recursive: true });
      await runKeygen(["-t", "ed25519", "-N", "", "-f", hostKey]);
      await runKeygen(["-t", "ed25519", "-N", "", "-f", clientKey]);
      await Deno.copyFile(`${clientKey}.pub`, authKeys);
      await Deno.chmod(authKeys, 0o600);
      await Deno.chmod(clientKey, 0o600);

      await Deno.writeTextFile(
        sshdConfig,
        [
          `Port ${port}`,
          "ListenAddress 127.0.0.1",
          `HostKey ${hostKey}`,
          `PidFile ${join(root, "sshd.pid")}`,
          `AuthorizedKeysFile ${authKeys}`,
          "PubkeyAuthentication yes",
          "PasswordAuthentication no",
          "KbdInteractiveAuthentication no",
          "UsePAM no",
          "StrictModes no",
          `AllowUsers ${user}`,
          "Subsystem sftp internal-sftp",
          "",
        ].join("\n"),
      );

      sshd = new Deno.Command(sshdPath!, {
        args: ["-D", "-e", "-f", sshdConfig],
        stdin: "null",
        stdout: "null",
        stderr: "piped",
      }).spawn();
      const sshdStderr = sshd.stderr.cancel().catch(() => {});

      await waitForPort(port);

      const store = new KnownHostsStore(stateDir);
      const conn: SshTargetConnection = {
        host: "127.0.0.1",
        sshUser: user,
        port,
        sshKeyPath: clientKey,
        workspace,
        targetKey: "loopback-vm",
      };

      // 1. Real quoting with spaces, single/double quotes, $VAR, backticks, newlines + disk-backed TMPDIR.
      const trickyArg = "a 'single' \"double\" $HOME `id`\nline2";
      const trickyEnv = "val with 'quotes' and\nnewline";
      const quoteEvents = [];
      for await (
        const ev of sshExec(
          defaultSshSpawner,
          conn,
          {
            argv: [
              "/bin/sh",
              "-c",
              'printf "%s|%s|%s" "$1" "$TRICKY_ENV" "$TMPDIR"',
              "--",
              trickyArg,
            ],
            env: { TRICKY_ENV: trickyEnv },
          },
          { knownHostsStore: store },
        )
      ) {
        quoteEvents.push(ev);
      }
      const stdout1 = quoteEvents
        .filter((e) => e.t === "stdout")
        .map((e) => dec.decode(decodeBase64(e.d)))
        .join("");
      assertEquals(stdout1, `${trickyArg}|${trickyEnv}|${workspace}/tmp`);
      assertEquals(quoteEvents.at(-1), { t: "exit", code: 0 });
      // First connect must have atomically pinned the loopback host key.
      assertEquals(await store.hasPinned("loopback-vm"), true);

      // 2. A different destination name uses the same strictly pinned key,
      // and a real exit 255 still arrives as an exit rather than a transport error.
      const hostKeyAlias = await store.pinnedHostAlias("loopback-vm");
      assert(hostKeyAlias);
      assertEquals(hostKeyAlias, `[127.0.0.1]:${port}`);
      const e255 = [];
      for await (
        const ev of sshExec(
          defaultSshSpawner,
          { ...conn, host: "localhost", hostKeyAlias },
          { argv: ["/bin/sh", "-c", "echo bye >&2; exit 255"] },
          { knownHostsStore: store },
        )
      ) {
        e255.push(ev);
      }
      assertEquals(e255.at(-1), { t: "exit", code: 255 });
      const e255Stderr = e255
        .filter((e) => e.t === "stderr")
        .map((e) => dec.decode(decodeBase64(e.d)))
        .join("");
      assertEquals(e255Stderr, "bye\n");

      // 3. Real killed-by-signal (SIGKILL) -> { t: "exit", code: 137, signal: "SIGKILL" }.
      const eSig = [];
      for await (
        const ev of sshExec(
          defaultSshSpawner,
          conn,
          { argv: ["/bin/sh", "-c", "kill -KILL $$"] },
          { knownHostsStore: store },
        )
      ) {
        eSig.push(ev);
      }
      assertEquals(eSig.at(-1), { t: "exit", code: 137, signal: "SIGKILL" });

      // 4. Forged child OTK-EXIT line stays in stderr and real exit code wins.
      const eForge = [];
      for await (
        const ev of sshExec(
          defaultSshSpawner,
          conn,
          {
            argv: [
              "/bin/sh",
              "-c",
              "printf 'before\\nOTK-EXIT:00000000000000000000000000000000:0:\\n' >&2; exit 17",
            ],
          },
          { knownHostsStore: store },
        )
      ) {
        eForge.push(ev);
      }
      assertEquals(eForge.at(-1), { t: "exit", code: 17 });
      const forgeStderr = eForge
        .filter((e) => e.t === "stderr")
        .map((e) => dec.decode(decodeBase64(e.d)))
        .join("");
      assert(
        forgeStderr.includes("OTK-EXIT:00000000000000000000000000000000:0:"),
      );

      // 5. Real SSH transport disconnect/refusal -> { t: "error", message } (NOT exit 255).
      const deadPort = reserveLoopbackPort();
      const eTransport = [];
      for await (
        const ev of sshExec(
          defaultSshSpawner,
          { ...conn, port: deadPort, targetKey: "dead-vm" },
          { argv: ["true"] },
          { knownHostsStore: store },
        )
      ) {
        eTransport.push(ev);
      }
      assertEquals(eTransport.at(-1)?.t, "error");
      assertEquals(await store.hasPinned("dead-vm"), false);

      // 6. Real process-group cancellation kills child AND grandchild `sleep 300`!
      const ac = new AbortController();
      let grandchildPid = 0;
      const cancelEvents = [];
      for await (
        const ev of sshExec(
          defaultSshSpawner,
          conn,
          {
            argv: [
              "/bin/sh",
              "-c",
              "sleep 300 & echo $!; wait",
            ],
            signal: ac.signal,
          },
          { knownHostsStore: store },
        )
      ) {
        cancelEvents.push(ev);
        if (ev.t === "stdout" && !grandchildPid) {
          const parsed = Number(dec.decode(decodeBase64(ev.d)).trim());
          if (Number.isInteger(parsed) && parsed > 1) {
            grandchildPid = parsed;
            ac.abort();
          }
        }
      }
      assert(grandchildPid > 1, "expected grandchild sleep PID");
      // Poll briefly for kernel process reaping after SIGTERM to process group.
      let alive = true;
      for (let i = 0; i < 40; i++) {
        alive = await isPidAlive(grandchildPid);
        if (!alive) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals(
        alive,
        false,
        `grandchild sleep PID ${grandchildPid} survived abort!`,
      );
      const cancelEnd = cancelEvents.at(-1);
      assert(
        cancelEnd?.t === "exit" &&
          (cancelEnd.signal === "SIGTERM" || cancelEnd.code === 143),
        `expected SIGTERM exit after abort, got ${JSON.stringify(cancelEnd)}`,
      );

      // 7. Real staged sync + corrupt-tar cleanup + pull SHA-256 round-trip!
      const srcDir = join(root, "sync-src");
      await Deno.mkdir(join(srcDir, "nested"), { recursive: true });
      const payloadBytes = new Uint8Array(4096);
      for (let i = 0; i < payloadBytes.length; i++) payloadBytes[i] = i & 0xff;
      await Deno.writeFile(join(srcDir, "nested", "blob.bin"), payloadBytes);
      await Deno.writeTextFile(join(srcDir, ".hidden"), "secret-dotfile\n");

      const tarBytes = await createTarBytes(srcDir);
      const syncRes = await sshSync(
        defaultSshSpawner,
        conn,
        {
          subdir: "repo",
          stream: new ReadableStream({
            start(c) {
              c.enqueue(tarBytes);
              c.close();
            },
          }),
        },
        { knownHostsStore: store },
      );
      assertEquals(syncRes, {
        bytes: tarBytes.byteLength,
        destination: join(workspace, "repo"),
      });
      assertEquals(
        await Deno.readFile(join(workspace, "repo", "nested", "blob.bin")),
        payloadBytes,
      );
      assertEquals(
        await Deno.readTextFile(join(workspace, "repo", ".hidden")),
        "secret-dotfile\n",
      );

      // Corrupt tar fails and leaves ZERO `.otk-sync-*` staging dirs behind!
      await assertRejects(() =>
        sshSync(
          defaultSshSpawner,
          conn,
          {
            subdir: "corrupt-dest",
            stream: new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode("not-a-valid-tar-archive"));
                c.close();
              },
            }),
          },
          { knownHostsStore: store },
        )
      );
      const wsEntries: string[] = [];
      for await (const entry of Deno.readDir(workspace)) {
        wsEntries.push(entry.name);
      }
      assert(
        !wsEntries.some((name) => name.startsWith(".otk-sync-")),
        `leftover staging dir in workspace: ${JSON.stringify(wsEntries)}`,
      );
      assert(!wsEntries.includes("corrupt-dest"));

      // Pull the synced binary file and verify exact bytes + SHA-256!
      const pulledChunks: Uint8Array[] = [];
      let endEvent: { sha256: string; size: number } | undefined;
      for await (
        const ev of sshPull(
          defaultSshSpawner,
          conn,
          { path: join(workspace, "repo", "nested", "blob.bin") },
          { knownHostsStore: store },
        )
      ) {
        if (ev.t === "data") pulledChunks.push(decodeBase64(ev.d));
        if (ev.t === "end") endEvent = { sha256: ev.sha256, size: ev.size };
        if (ev.t === "error") {
          throw new Error(`unexpected pull error: ${ev.message}`);
        }
      }
      const pulled = new Uint8Array(
        pulledChunks.reduce((n, c) => n + c.byteLength, 0),
      );
      let off = 0;
      for (const c of pulledChunks) {
        pulled.set(c, off);
        off += c.byteLength;
      }
      assertEquals(pulled, payloadBytes);
      assertEquals(endEvent, {
        sha256: createHash("sha256").update(payloadBytes).digest("hex"),
        size: payloadBytes.byteLength,
      });

      // Cleanup known_hosts via forget().
      assertEquals(await store.forget("loopback-vm"), true);
      assertEquals(await store.hasPinned("loopback-vm"), false);

      await sshdStderr;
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
