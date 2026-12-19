// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { TargetError } from "@otk/target-contract";
import {
  DEFAULT_ALLOWED_SECRET_ENV_VARS,
  defaultSecretsDir,
  isValidTargetSecretRef,
  parseTargetSecretRef,
  resolveTargetSecret,
} from "../../../core/features/target-secrets.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

test("parseTargetSecretRef accepts allowlisted env vars and strict filenames only", () => {
  assert(DEFAULT_ALLOWED_SECRET_ENV_VARS.has("DIGITALOCEAN_ACCESS_TOKEN"));
  assert(DEFAULT_ALLOWED_SECRET_ENV_VARS.has("PROXMOX_API_TOKEN"));

  assertEquals(parseTargetSecretRef("env:DIGITALOCEAN_ACCESS_TOKEN"), {
    kind: "env",
    name: "DIGITALOCEAN_ACCESS_TOKEN",
  });
  assertEquals(parseTargetSecretRef("file:do-token"), {
    kind: "file",
    name: "do-token",
  });
  assertEquals(parseTargetSecretRef("file:pve_prod.token-1"), {
    kind: "file",
    name: "pve_prod.token-1",
  });
  assertEquals(
    parseTargetSecretRef("env:CUSTOM_ALLOWED", {
      allowedEnvVars: ["CUSTOM_ALLOWED"],
    }),
    { kind: "env", name: "CUSTOM_ALLOWED" },
  );

  // Non-allowlisted env vars are rejected.
  for (
    const bad of ["env:PATH", "env:HOME", "env:GH_TOKEN", "env:lower_case"]
  ) {
    assertEquals(isValidTargetSecretRef(bad), false);
    assertThrows(() => parseTargetSecretRef(bad), TargetError);
  }

  // Arbitrary host paths, traversal, dotfiles, slashes, and raw tokens are rejected.
  const rawToken = "dop_v1_supersecretvalue1234567890abcdef";
  for (
    const bad of [
      "",
      "   ",
      "/etc/passwd",
      "/home/user/.config/otk/secrets/token",
      "~/.config/otk/secrets/token",
      "file:/etc/passwd",
      "file:../outside",
      "file:sub/token",
      "file:sub\\token",
      "file:.hidden",
      "file:..",
      "file:bad name",
      "env:DIGITALOCEAN_ACCESS_TOKEN\n",
      rawToken,
      123,
      null,
    ]
  ) {
    assertEquals(isValidTargetSecretRef(bad), false);
    try {
      parseTargetSecretRef(bad);
      throw new Error(`Expected rejection for ${String(bad)}`);
    } catch (error) {
      assert(error instanceof TargetError);
      // Never echo an accidentally pasted raw token in error text!
      assert(!error.message.includes(rawToken));
      assert(!error.safeMessage.includes(rawToken));
    }
  }
});

test("resolveTargetSecret resolves allowlisted env vars and rejects unset or unallowlisted vars", async () => {
  const env = new Map<string, string>([
    ["DIGITALOCEAN_ACCESS_TOKEN", "  secret-from-env\n"],
    ["UNALLOWLISTED_VAR", "must-never-be-read"],
  ]);
  const getEnv = (name: string) => env.get(name);

  assertEquals(
    await resolveTargetSecret("env:DIGITALOCEAN_ACCESS_TOKEN", { getEnv }),
    "secret-from-env",
  );

  await assertRejects(
    () => resolveTargetSecret("env:PROXMOX_API_TOKEN", { getEnv }),
    TargetError,
    "not set",
  );

  await assertRejects(
    () => resolveTargetSecret("env:UNALLOWLISTED_VAR", { getEnv }),
    TargetError,
    "not allowlisted",
  );

  assertEquals(
    defaultSecretsDir((
      name,
    ) => (name === "HOME" ? "/home/example" : undefined)),
    "/home/example/.config/otk/secrets",
  );
  assertThrows(
    () => defaultSecretsDir(() => undefined),
    TargetError,
  );
});

test("resolveTargetSecret reads verified 0600 regular files and rejects symlinks, bad perms, dirs, oversized, empty, and leaking errors", async () => {
  const root = await fixture();
  const secretsDir = join(root, "secrets");
  await Deno.mkdir(secretsDir, { mode: 0o700 });

  // 1. Valid 0600 regular file.
  const goodPath = join(secretsDir, "do-token");
  await Deno.writeTextFile(goodPath, "secret-file-token-abc\n");
  await Deno.chmod(goodPath, 0o600);
  assertEquals(
    await resolveTargetSecret("file:do-token", { secretsDir }),
    "secret-file-token-abc",
  );

  // 2. Bad permissions (0644, 0640, 0660, 0400, 0700) are rejected without leaking content.
  for (const mode of [0o644, 0o640, 0o660, 0o400, 0o700]) {
    const name = `perm-${mode.toString(8)}`;
    const p = join(secretsDir, name);
    const payload = `sensitive-perm-secret-${mode}`;
    await Deno.writeTextFile(p, payload);
    await Deno.chmod(p, mode);
    const err = await assertRejects(
      () => resolveTargetSecret(`file:${name}`, { secretsDir }),
      TargetError,
      "0600",
    );
    assert(!err.message.includes(payload));
    assert(!err.safeMessage.includes(payload));
  }

  // 3. Symlink file inside secretsDir pointing to a 0600 file is rejected.
  const outsidePath = join(root, "outside-secret");
  const outsidePayload = "outside-secret-payload-xyz";
  await Deno.writeTextFile(outsidePath, outsidePayload);
  await Deno.chmod(outsidePath, 0o600);
  const linkPath = join(secretsDir, "sym-token");
  await Deno.symlink(outsidePath, linkPath);
  const symErr = await assertRejects(
    () => resolveTargetSecret("file:sym-token", { secretsDir }),
    TargetError,
    "symlink",
  );
  assert(!symErr.message.includes(outsidePayload));

  // 4. Symlinked secretsDir itself is rejected.
  const symlinkDir = join(root, "secrets-link");
  await Deno.symlink(secretsDir, symlinkDir);
  await assertRejects(
    () => resolveTargetSecret("file:do-token", { secretsDir: symlinkDir }),
    TargetError,
    "non-symlink directory",
  );

  // 5. Subdirectory named like a secret file is rejected.
  await Deno.mkdir(join(secretsDir, "not-a-file"), { mode: 0o700 });
  await assertRejects(
    () => resolveTargetSecret("file:not-a-file", { secretsDir }),
    TargetError,
    "regular file",
  );

  // 6. Empty / whitespace-only file is rejected.
  const emptyPath = join(secretsDir, "empty-token");
  await Deno.writeTextFile(emptyPath, "   \n");
  await Deno.chmod(emptyPath, 0o600);
  await assertRejects(
    () => resolveTargetSecret("file:empty-token", { secretsDir }),
    TargetError,
    "empty",
  );

  // 7. Oversized file is rejected without leaking content.
  const bigPath = join(secretsDir, "big-token");
  const bigPayload = "SUPERSECRET_".repeat(40);
  await Deno.writeTextFile(bigPath, bigPayload);
  await Deno.chmod(bigPath, 0o600);
  const bigErr = await assertRejects(
    () => resolveTargetSecret("file:big-token", { secretsDir, maxBytes: 64 }),
    TargetError,
    "maximum allowed size",
  );
  assert(!bigErr.message.includes("SUPERSECRET_"));

  // 8. Non-UTF-8 binary file is rejected without echoing bytes.
  const binPath = join(secretsDir, "bin-token");
  await Deno.writeFile(binPath, new Uint8Array([0xff, 0xfe, 0xfd]));
  await Deno.chmod(binPath, 0o600);
  await assertRejects(
    () => resolveTargetSecret("file:bin-token", { secretsDir }),
    TargetError,
    "could not be read",
  );

  // 9. Missing file is rejected cleanly.
  await assertRejects(
    () => resolveTargetSecret("file:missing-token", { secretsDir }),
    TargetError,
    "not available",
  );
});
