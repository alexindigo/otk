// SPDX-License-Identifier: LGPL-3.0-only
import { decodeBase64 } from "@std/encoding/base64";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { AgentClient, AgentError } from "../agent.ts";
import { fingerprint, signingKeyType, verifySshSignature } from "../keys.ts";
import { concat, sshString, uint32 } from "../wire.ts";
import { preimage } from "./test-data.ts";

async function command(
  name: string,
  args: string[],
  env?: Record<string, string>,
) {
  const out = await new Deno.Command(name, {
    args,
    env,
    stdin: "null",
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout);
}

async function awaitSocket(path: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await Deno.stat(path)).isSocket) return;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Test ssh-agent did not create its socket");
}

Deno.test("AgentClient and verification interoperate with an isolated OpenSSH agent", async () => {
  const dir = await Deno.makeTempDir({ prefix: "sign-" });
  const path = `${dir}/a`;
  const agentProcess = new Deno.Command("ssh-agent", {
    args: ["-D", "-a", path],
    stdout: "null",
    stderr: "null",
  }).spawn();
  try {
    await awaitSocket(path);
    const client = new AgentClient(path);
    const data = preimage();
    assertEquals(await client.identities(), []);
    for (
      const [kind, size, flags] of [
        ["ed25519", "", [0]],
        ["rsa", "2048", [2, 4]],
        ["ecdsa", "256", [0]],
        ["ecdsa", "384", [0]],
        ["ecdsa", "521", [0]],
      ] as const
    ) {
      const key = `${dir}/${kind}${size}`;
      await command("ssh-keygen", [
        "-qt",
        kind,
        "-N",
        "",
        "-C",
        `${kind}${size}`,
        "-f",
        key,
        ...(size ? ["-b", size] : []),
      ]);
      const publicKey = decodeBase64(
        (await Deno.readTextFile(`${key}.pub`)).split(" ")[1],
      );
      assertEquals(
        signingKeyType(publicKey),
        (await Deno.readTextFile(`${key}.pub`)).split(" ")[0],
      );
      assertThrows(() => signingKeyType(concat(publicKey, Uint8Array.of(0))));
      const expected =
        (await command("ssh-keygen", ["-lf", `${key}.pub`])).split(" ")[1];
      assertEquals(await fingerprint(publicKey), expected);
      await command("ssh-add", [key], { SSH_AUTH_SOCK: path });
      const found = (await client.identities()).find(({ comment }) =>
        comment === `${kind}${size}`
      );
      assertEquals(found?.keyBlob, publicKey);
      for (const flag of flags) {
        const sig = await client.sign(publicKey, data, flag);
        assert(await verifySshSignature(publicKey, data, sig));
        assertEquals(
          await verifySshSignature(
            publicKey,
            preimage("git", "sha256", 32),
            sig,
          ),
          false,
        );
        assertEquals(
          await verifySshSignature(publicKey, data, sig.subarray(0, -1)),
          false,
        );
        assertEquals(
          await verifySshSignature(publicKey.subarray(0, -1), data, sig),
          false,
        );
      }
    }
    const missingKey = sshString(new TextEncoder().encode("missing"));
    await assertRejects(
      () => client.sign(missingKey, data, 0),
      AgentError,
      "refused",
    );
  } finally {
    agentProcess.kill("SIGTERM");
    await agentProcess.status;
    await Deno.remove(dir, { recursive: true });
  }
});

async function withReply(
  reply: Uint8Array | undefined,
  run: (agent: AgentClient) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "agt-" });
  const path = `${dir}/a`;
  const listener = Deno.listen({ transport: "unix", path });
  const exchange = (async function replyOnce() {
    using conn = await listener.accept();
    if (reply) {
      for (const byte of reply) await conn.write(Uint8Array.of(byte));
    } else {
      const request = new Uint8Array(32);
      while (await conn.read(request) !== null) {
        // Hold the connection open until the client's deadline closes it.
      }
    }
  })();
  try {
    await run(new AgentClient(path, reply ? 3_000 : 100));
    await exchange;
  } finally {
    listener.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("AgentClient checks packet bounds, types and complete payloads", async () => {
  await withReply(
    sshString(concat(Uint8Array.of(12), uint32(0))),
    async (client) => {
      assertEquals(await client.identities(), []);
    },
  );
  for (
    const reply of [
      uint32(0),
      uint32(256 * 1024 + 1),
      concat(uint32(5), Uint8Array.of(12)),
      sshString(concat(Uint8Array.of(12), uint32(0xffff_ffff))),
      sshString(concat(Uint8Array.of(12), uint32(0), Uint8Array.of(0))),
      sshString(Uint8Array.of(6)),
    ]
  ) {
    await withReply(reply, async (client) => {
      await assertRejects(() => client.identities(), AgentError);
    });
  }
  await withReply(
    sshString(concat(Uint8Array.of(14), uint32(0))),
    async (client) => {
      await assertRejects(
        () => client.sign(Uint8Array.of(1), preimage(), 0),
        AgentError,
        "Empty",
      );
    },
  );
  await withReply(undefined, async (client) => {
    await assertRejects(() => client.identities(), AgentError, "timed out");
  });
});
