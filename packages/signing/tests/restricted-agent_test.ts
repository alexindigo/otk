// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  openRestrictedAgent,
  restrictedSigningRequest,
} from "../restricted-agent.ts";
import { AgentClient, AgentError } from "../agent.ts";
import { join } from "@std/path";
import { verifySshSignature } from "../keys.ts";
import { concat, sshString, uint32 } from "../wire.ts";
import { hostboundPublickey, userauth } from "./test-data.ts";

const text = new TextEncoder();
const publicKey = concat(
  sshString(text.encode("ssh-ed25519")),
  sshString(new Uint8Array(32)),
);
const payload = concat(
  text.encode("SSHSIG"),
  sshString(text.encode("git")),
  sshString(new Uint8Array()),
  sshString(text.encode("sha256")),
  sshString(new Uint8Array(32)),
);

function request(key = publicKey, data = payload, flags = 0) {
  return concat(
    Uint8Array.of(13),
    sshString(key),
    sshString(data),
    uint32(flags),
  );
}

Deno.test("restricted agent lists only the pinned key and parses a git request", () => {
  assertEquals(restrictedSigningRequest(Uint8Array.of(11), publicKey), {
    kind: "identities",
    response: concat(
      Uint8Array.of(12),
      uint32(1),
      sshString(publicKey),
      sshString(new Uint8Array()),
    ),
  });
  assertEquals(restrictedSigningRequest(request(), publicKey), {
    kind: "sign",
    data: payload,
    flags: 0,
  });
});

Deno.test("restricted Unix agent rejects a login payload before dispatch and closes", async () => {
  const root = await Deno.makeTempDir({
    dir: Deno.env.get("TMPDIR"),
    prefix: "restricted-",
  });
  let calls = 0;
  const abort = new AbortController();
  async function sign() {
    calls++;
    return await Promise.resolve(new Uint8Array());
  }
  const agent = await openRestrictedAgent(root, publicKey, sign, abort.signal);
  try {
    const client = new AgentClient(join(root, agent.name));
    assertEquals(await client.identities(), [{
      keyBlob: publicKey,
      comment: "",
    }]);
    await assertRejects(
      () => client.sign(publicKey, text.encode("userauth data"), 0),
      AgentError,
      "refused",
    );
    await agent.done;
    await assertRejects(
      () => Deno.lstat(join(root, agent.name)),
      Deno.errors.NotFound,
    );
    assertEquals(calls, 0);
  } finally {
    agent.close();
    await agent.done;
    await Deno.remove(root);
  }
});

Deno.test("restricted agent rejects non-git bytes, other keys, flags and messages", () => {
  for (
    const input of [
      request(publicKey, text.encode("not a git SSHSIG")),
      request(new Uint8Array(16)),
      request(publicKey, payload, 2),
      concat(request(), Uint8Array.of(0)),
      Uint8Array.of(17),
      Uint8Array.of(11, 0),
    ]
  ) {
    assertEquals(restrictedSigningRequest(input, publicKey), {
      kind: "refuse",
    });
  }
});

Deno.test("restricted agent separates SSH transport auth from commit signing", () => {
  for (
    const data of [
      userauth(publicKey),
      userauth(publicKey, { method: hostboundPublickey, hostKey: publicKey }),
    ]
  ) {
    assertEquals(
      restrictedSigningRequest(
        request(publicKey, data),
        publicKey,
        "ssh-userauth",
      ),
      { kind: "sign", data, flags: 0 },
    );
    assertEquals(
      restrictedSigningRequest(request(publicKey, data), publicKey),
      {
        kind: "refuse",
      },
    );
  }
  const otherKey = publicKey.slice();
  otherKey[otherKey.length - 1] = 2;
  for (
    const data of [
      payload,
      text.encode("arbitrary bytes"),
      userauth(otherKey),
      userauth(publicKey, { service: "ssh-userauth" }),
      userauth(publicKey, { method: "password" }),
    ]
  ) {
    assertEquals(
      restrictedSigningRequest(
        request(publicKey, data),
        publicKey,
        "ssh-userauth",
      ),
      { kind: "refuse" },
    );
  }
});

Deno.test("one SSH transport signature retires the restricted Unix socket", async () => {
  const pair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  const type = sshString(text.encode("ssh-ed25519"));
  const key = concat(
    type,
    sshString(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    ),
  );
  const data = userauth(key, {
    method: hostboundPublickey,
    hostKey: publicKey,
  });
  const root = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const abort = new AbortController();
  const signed: Uint8Array[] = [];
  async function sign(message: Uint8Array) {
    signed.push(message);
    return concat(
      type,
      sshString(
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            pair.privateKey,
            new Uint8Array(message),
          ),
        ),
      ),
    );
  }
  try {
    const agent = await openRestrictedAgent(
      root,
      key,
      sign,
      abort.signal,
      undefined,
      undefined,
      "ssh-userauth",
    );
    const path = join(root, agent.name);
    try {
      const client = new AgentClient(path);
      assertEquals(await client.identities(), [{ keyBlob: key, comment: "" }]);
      assert(
        await verifySshSignature(key, data, await client.sign(key, data, 0)),
      );
      assertEquals(signed, [data]);
      await agent.done;
      await assertRejects(() => Deno.lstat(path), Deno.errors.NotFound);
    } finally {
      agent.close();
      await agent.done;
    }
  } finally {
    await Deno.remove(root);
  }
});
