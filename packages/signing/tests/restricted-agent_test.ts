// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  openRestrictedAgent,
  restrictedSigningRequest,
} from "../restricted-agent.ts";
import { AgentClient, AgentError } from "../agent.ts";
import { join } from "@std/path";
import { concat, sshString, uint32 } from "../wire.ts";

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
