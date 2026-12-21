// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { fingerprint, publicKeyFileFingerprint } from "../keys.ts";
import { concat, sshString } from "../wire.ts";

const text = new TextEncoder();

function ed25519Blob(fill: number): Uint8Array {
  return concat(
    sshString(text.encode("ssh-ed25519")),
    sshString(new Uint8Array(32).fill(fill)),
  );
}

Deno.test("publicKeyFileFingerprint parses a single SSH public key and rejects malformed or multi-key files", async () => {
  const blobA = ed25519Blob(1);
  const blobB = ed25519Blob(2);
  const lineA = `ssh-ed25519 ${encodeBase64(blobA)} alex@host (1Password)`;
  const lineB = `ssh-ed25519 ${encodeBase64(blobB)} second@host`;
  const fpA = await fingerprint(blobA);

  assertEquals(await publicKeyFileFingerprint(`${lineA}\n`), fpA);
  assertEquals(
    await publicKeyFileFingerprint(`\n# comment line\n  ${lineA}  \r\n\n`),
    fpA,
  );

  await assertRejects(
    () => publicKeyFileFingerprint(""),
    Error,
    "contains no key",
  );
  await assertRejects(
    () => publicKeyFileFingerprint("# only comment\n   \n"),
    Error,
    "contains no key",
  );
  await assertRejects(
    () => publicKeyFileFingerprint(`${lineA}\n${lineB}\n`),
    Error,
    "more than one key",
  );
  await assertRejects(
    () => publicKeyFileFingerprint(`ssh-rsa ${encodeBase64(blobA)}\n`),
    Error,
    "type mismatch",
  );
  await assertRejects(
    () => publicKeyFileFingerprint("ssh-ed25519 !!!not-base64!!!\n"),
    Error,
    "Invalid SSH public key",
  );
  await assertRejects(
    () => publicKeyFileFingerprint(`${lineA}\0`),
    Error,
    "Invalid SSH public key",
  );
  await assertRejects(
    () =>
      publicKeyFileFingerprint(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
      ),
    Error,
    "more than one key",
  );
});
