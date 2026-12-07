// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { checkSignFlags, parseSshsigPreimage, SshsigError } from "../sshsig.ts";
import { concat } from "../wire.ts";
import { preimage } from "./test-data.ts";

Deno.test("parseSshsigPreimage accepts only complete git SHA-2 preimages", () => {
  for (const [hash, size] of [["sha256", 32], ["sha512", 64]] as const) {
    assertEquals(parseSshsigPreimage(preimage("git", hash, size)), {
      namespace: "git",
      hash,
      digest: new Uint8Array(size).fill(0xac),
    });
  }
  for (
    const bytes of [
      preimage("git", "sha512", 64, "", "BADMAG"),
      preimage("file"),
      preimage(""),
      preimage("git2"),
      preimage("\ufeffgit"),
      preimage("git", "sha512", 64, "\0"),
      preimage("git", "sha1", 20),
      preimage("git", "sha512", 32),
      preimage("git", "sha256", 64),
      concat(preimage(), Uint8Array.of(0)),
    ]
  ) assertThrows(() => parseSshsigPreimage(bytes), SshsigError);
  const valid = preimage();
  for (let i = 0; i < valid.length; i++) {
    assertThrows(() => parseSshsigPreimage(valid.subarray(0, i)), SshsigError);
  }
});

Deno.test("checkSignFlags accepts exactly the allowed flags for each key family", () => {
  for (const flags of [0, 1, 2, 3, 4, 5, 6, 7, 8, -1, 2 ** 32, NaN]) {
    assertEquals(checkSignFlags("ssh-rsa", flags), flags === 2 || flags === 4);
    assertEquals(checkSignFlags("ssh-ed25519", flags), flags === 0);
    assertEquals(checkSignFlags("ecdsa-sha2-nistp256", flags), flags === 0);
  }
});
