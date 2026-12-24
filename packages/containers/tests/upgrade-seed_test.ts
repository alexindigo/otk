// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import policy from "../upgrade-home.json" with { type: "json" };
import { seedUpgradeHome } from "../upgrade-seed.ts";

Deno.test("seedUpgradeHome copies private config without replacing target files or following links", async () => {
  const root = await Deno.makeTempDir();
  try {
    const source = join(root, "source");
    const target = join(root, "target");
    const outside = join(root, "outside");
    for (const dir of [source, target, outside]) {
      await Deno.mkdir(join(dir, ".ssh"), { recursive: true });
    }
    const existing = join(target, ".ssh/identity");
    await Deno.writeTextFile(existing, "target fixture");
    await Deno.writeTextFile(join(source, ".ssh/identity"), "source fixture");
    await Deno.writeTextFile(join(source, ".gitconfig"), "git fixture", {
      mode: 0o644,
    });
    await Deno.writeTextFile(join(source, ".ssh/source-file"), "copy fixture");
    await Deno.writeTextFile(join(outside, "file"), "outside fixture");
    await Deno.symlink(outside, join(source, ".config"));
    await Deno.symlink(outside, join(target, ".ssh/linked-directory"));
    await Deno.mkdir(join(source, ".ssh/linked-directory"));
    await Deno.writeTextFile(
      join(source, ".ssh/linked-directory/never-created"),
      "skip fixture",
    );
    await Deno.symlink(join(outside, "file"), join(source, ".ssh/source-link"));
    await Deno.symlink(join(outside, "file"), join(target, ".ssh/target-link"));
    await Deno.writeTextFile(join(source, ".ssh/target-link"), "skip fixture");
    await Deno.mkdir(join(source, ".gnupg/private-keys-v1.d"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(source, ".gnupg/private-keys-v1.d/key"),
      "key fixture",
    );
    await Deno.mkdir(join(source, ".ssh/probe-fixture"));
    await Deno.mkdir(join(source, ".ssh/backups"));
    await Deno.writeTextFile(join(source, ".ssh/work.lock"), "");
    await Deno.writeTextFile(join(source, ".ssh", policy.database), "");
    const fifo = await new Deno.Command("mkfifo", {
      args: [join(source, ".gnupg/fifo")],
    }).output();
    assert(fifo.success);
    const socket = Deno.listen({
      transport: "unix",
      path: join(source, ".gnupg/socket"),
    });
    try {
      await seedUpgradeHome(source, target);
      await Deno.writeTextFile(join(source, ".gitconfig"), "updated fixture");
      await seedUpgradeHome(source, target);
    } finally {
      socket.close();
    }

    assert((await Deno.readTextFile(existing)) === "target fixture");
    assert(
      (await Deno.readTextFile(join(target, ".gitconfig"))) === "git fixture",
    );
    assert(
      (await Deno.readTextFile(join(target, ".ssh/source-file"))) ===
        "copy fixture",
    );
    assert(
      (await Deno.readTextFile(join(outside, "file"))) === "outside fixture",
    );
    await assertRejects(
      () => Deno.lstat(join(outside, "never-created")),
      Deno.errors.NotFound,
    );
    assert((await Deno.lstat(join(target, ".ssh/target-link"))).isSymlink);
    assertEquals(
      (await Deno.stat(join(target, ".gitconfig"))).mode! & 0o777,
      0o600,
    );
    assertEquals(
      (await Deno.stat(join(target, ".gnupg/private-keys-v1.d"))).mode! & 0o777,
      0o700,
    );
    assertEquals(
      (await Deno.stat(join(target, ".gnupg/private-keys-v1.d/key"))).mode! &
        0o777,
      0o600,
    );
    for (
      const path of [
        ".config",
        ".gnupg/socket",
        ".gnupg/fifo",
        ".ssh/backups",
        ".ssh/probe-fixture",
        ".ssh/source-link",
        ".ssh/work.lock",
        join(".ssh", policy.database),
      ]
    ) {
      await assertRejects(
        () => Deno.lstat(join(target, path)),
        Deno.errors.NotFound,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
