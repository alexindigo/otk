// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  checkSignFlags,
  parseSshsigPreimage,
  parseSshUserauthPreimage,
  SshsigError,
} from "../sshsig.ts";
import { concat, sshString } from "../wire.ts";
import { hostboundPublickey, preimage, userauth } from "./test-data.ts";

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

const text = new TextEncoder();
const ed25519 = concat(
  sshString(text.encode("ssh-ed25519")),
  sshString(new Uint8Array(32)),
);
const rsa = concat(
  sshString(text.encode("ssh-rsa")),
  sshString(Uint8Array.of(1, 0, 1)),
  sshString(Uint8Array.of(1, 2, 3)),
);
const ecdsa = concat(
  sshString(text.encode("ecdsa-sha2-nistp256")),
  sshString(text.encode("nistp256")),
  sshString(concat(Uint8Array.of(4), new Uint8Array(64))),
);

Deno.test("parseSshUserauthPreimage accepts standard and OpenSSH hostbound publickey requests", () => {
  for (
    const [key, algorithm] of [
      [ed25519, "ssh-ed25519"],
      [rsa, "rsa-sha2-256"],
      [rsa, "rsa-sha2-512"],
      [rsa, "ssh-rsa"],
      [ecdsa, "ecdsa-sha2-nistp256"],
    ] as const
  ) {
    assertEquals(parseSshUserauthPreimage(userauth(key, { algorithm }), key), {
      username: "git",
      algorithm,
    });
    assertEquals(
      parseSshUserauthPreimage(
        userauth(key, { algorithm, method: hostboundPublickey, hostKey: rsa }),
        key,
      ),
      { username: "git", algorithm },
    );
  }
});

Deno.test("parseSshUserauthPreimage rejects malformed preimages and other purposes", () => {
  const valid = userauth(ed25519);
  const bound = userauth(ed25519, {
    method: hostboundPublickey,
    hostKey: ed25519,
  });
  for (
    const bytes of [
      preimage(),
      userauth(rsa),
      userauth(rsa, { method: hostboundPublickey, hostKey: ed25519 }),
      userauth(ed25519, { type: 51 }),
      userauth(ed25519, { user: "" }),
      userauth(ed25519, { user: "git\n" }),
      userauth(ed25519, { user: "gít" }),
      userauth(ed25519, { user: "a".repeat(129) }),
      userauth(ed25519, { sessionID: new Uint8Array(15) }),
      userauth(ed25519, { sessionID: new Uint8Array(257) }),
      userauth(ed25519, { service: "ssh-userauth" }),
      userauth(ed25519, { method: "password" }),
      userauth(ed25519, { signed: 0 }),
      userauth(ed25519, { signed: 2 }),
      userauth(ed25519, { algorithm: "rsa-sha2-256" }),
      userauth(ed25519, { hostKey: ed25519 }),
      userauth(ed25519, { method: hostboundPublickey }),
      userauth(ed25519, {
        method: hostboundPublickey,
        hostKey: new Uint8Array(),
      }),
      userauth(ed25519, {
        method: hostboundPublickey,
        hostKey: sshString(text.encode("ssh-ed25519")),
      }),
      concat(valid, Uint8Array.of(0)),
      concat(bound, Uint8Array.of(0)),
    ]
  ) assertThrows(() => parseSshUserauthPreimage(bytes, ed25519));
  for (let i = 0; i < bound.length; i++) {
    assertThrows(() => parseSshUserauthPreimage(bound.subarray(0, i), ed25519));
  }
});
