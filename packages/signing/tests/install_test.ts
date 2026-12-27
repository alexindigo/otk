// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  renderGitSigningWrapper,
  signingWrapperMarker,
} from "../git-wrapper.ts";
import {
  containerSshShimMarker,
  renderContainerSshShim,
  renderGitSshAuthWrapper,
  sshAuthWrapperMarker,
} from "../ssh-auth-wrapper.ts";
import {
  captureOwnedSocket,
  checkDirectoryOwner,
  installSigning,
  signingProcessOwner,
  signingSocketName,
} from "../install.ts";

Deno.test("signing requires real directories owned by the OTK UID", () => {
  const owner = { isDirectory: true, isSymlink: false, uid: 1000 };
  checkDirectoryOwner("fixture", owner, 1000);
  for (
    const candidate of [
      { ...owner, uid: 1001 },
      { ...owner, isSymlink: true },
      { ...owner, isDirectory: false },
    ]
  ) {
    assertThrows(
      () => checkDirectoryOwner("fixture", candidate, 1000),
      Error,
      "conflict",
    );
  }
});

Deno.test("install marks only new signing directories and rejects missing, altered, or linked components", async () => {
  const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  try {
    const uid = await signingProcessOwner(home);
    assertEquals(uid, (await Deno.lstat(home)).uid);
    await Deno.symlink(home, join(home, ".local"));
    await assertRejects(
      () => installSigning(home, "container", uid),
      Error,
      "conflict",
    );
    await Deno.remove(join(home, ".local"));
    const directory = join(home, ".local/share/otk-signing");
    await Deno.mkdir(directory, { recursive: true });
    await assertRejects(
      () => installSigning(home, "container", uid),
      Error,
      "marker conflict",
    );
    await Deno.remove(directory);
    const first = await installSigning(home, "container", uid);
    assertEquals(first.path, directory);
    await first.validate();
    assertEquals(
      (await installSigning(home, "container", uid)).path,
      directory,
    );
    const path = join(home, ".local/bin/git-ssh-sign");
    await Deno.writeTextFile(path, "user wrapper\n");
    await assertRejects(
      () => installSigning(home, "container", uid),
      Error,
      "conflicts",
    );
    assertEquals(await Deno.readTextFile(path), "user wrapper\n");
    await Deno.writeTextFile(join(directory, ".otk-owned"), "not OTK's marker");
    await assertRejects(() => first.validate(), Error, "marker conflict");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("socket cleanup retires only the recorded filesystem identity", async () => {
  const root = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const directory = await installSigning(
    root,
    "container",
    await signingProcessOwner(root),
  );
  const name = signingSocketName("b");
  assertMatch(name, /^b-[0-9a-f]{10}$/);
  assertNotEquals(name, signingSocketName("b"));
  const path = join(directory.path, name);
  try {
    const socket = Deno.listen({ transport: "unix", path });
    const remove = await captureOwnedSocket(path, directory.validate);
    socket.close();
    await remove();
    await assertRejects(() => Deno.lstat(path), Deno.errors.NotFound);
    await Deno.writeTextFile(path, "not a socket", { createNew: true });
    await remove();
    assertEquals(await Deno.readTextFile(path), "not a socket");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("managed wrappers upgrade atomically without replacing an already current file", async () => {
  const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  try {
    const uid = await signingProcessOwner(home);
    await installSigning(home, "container", uid);
    const path = join(home, ".local/bin/git-ssh-sign");
    const legacy = `#!/bin/sh\n${signingWrapperMarker}\nexit 0\n`;
    await Deno.writeTextFile(path, legacy);
    using opened = await Deno.open(path, { read: true });
    const before = await opened.stat();
    await installSigning(home, "container", uid);
    const after = await Deno.lstat(path);
    assertNotEquals(after.ino, before.ino);
    assertEquals((await opened.stat()).size, legacy.length);
    assertEquals(
      await Deno.readTextFile(path),
      renderGitSigningWrapper("container"),
    );
    await installSigning(home, "container", uid);
    assertEquals((await Deno.lstat(path)).ino, after.ino);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("SSH auth wrappers install in the bin directory and protect existing user files", async () => {
  for (const target of ["host", "container"] as const) {
    const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
    const path = join(home, ".local/bin/git-ssh-auth");
    try {
      const uid = await signingProcessOwner(home);
      const directory = await installSigning(home, target, uid);
      assertEquals(
        await Deno.readTextFile(join(home, ".local/bin/git-ssh-sign")),
        renderGitSigningWrapper(target),
      );
      if (target === "host") {
        assertEquals(
          await Deno.readTextFile(join(directory.path, "git-ssh-sign")),
          renderGitSigningWrapper("host"),
        );
      }
      assertEquals(
        await Deno.readTextFile(path),
        renderGitSshAuthWrapper(target),
      );
      assertEquals((await Deno.lstat(path)).mode! & 0o777, 0o700);
      const shimPath = join(home, ".local/bin/otk-ssh");
      if (target === "container") {
        assertEquals(
          await Deno.readTextFile(shimPath),
          renderContainerSshShim(),
        );
        assertEquals((await Deno.lstat(shimPath)).mode! & 0o777, 0o700);
        const oldShim = `#!/bin/sh\n${containerSshShimMarker}\nexit 0\n`;
        await Deno.writeTextFile(shimPath, oldShim);
        using openedShim = await Deno.open(shimPath, { read: true });
        await installSigning(home, target, uid);
        assertNotEquals(
          (await Deno.lstat(shimPath)).ino,
          (await openedShim.stat()).ino,
        );
        assertEquals(
          await Deno.readTextFile(shimPath),
          renderContainerSshShim(),
        );
      } else {
        await assertRejects(() => Deno.lstat(shimPath), Deno.errors.NotFound);
      }
      const previous = `#!/bin/sh\n${sshAuthWrapperMarker}\nexit 0\n`;
      await Deno.writeTextFile(path, previous);
      using opened = await Deno.open(path, { read: true });
      await installSigning(home, target, uid);
      assertNotEquals((await Deno.lstat(path)).ino, (await opened.stat()).ino);
      assertEquals((await opened.stat()).size, previous.length);
      await Deno.writeTextFile(path, "#!/bin/sh\n# user wrapper\n");
      if (target === "host") {
        const warnings: string[] = [];
        const installed = await installSigning(
          home,
          target,
          uid,
          (warning: string) => warnings.push(warning),
        );
        await installed.validate();
        assertEquals(warnings.length, 1);
        assertEquals(warnings[0].includes(path), true);
      } else {
        await assertRejects(
          () => installSigning(home, target, uid),
          Error,
          "conflicts",
        );
      }
      assertEquals(
        await Deno.readTextFile(path),
        "#!/bin/sh\n# user wrapper\n",
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  }
});

Deno.test("host signing reports a linked bin directory and never writes through it", async () => {
  const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  try {
    const uid = await signingProcessOwner(home);
    const bin = join(home, ".local/bin");
    const linked = join(home, "other-bin");
    await Deno.mkdir(join(home, ".local"));
    await Deno.mkdir(linked);
    await Deno.symlink(linked, bin);
    const warnings: string[] = [];
    const directory = await installSigning(
      home,
      "host",
      uid,
      (warning: string) => warnings.push(warning),
    );
    await directory.validate();
    assertEquals(
      await Deno.readTextFile(join(directory.path, "git-ssh-sign")),
      renderGitSigningWrapper("host"),
    );
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0].includes(bin), true);
    for (const name of ["git-ssh-sign", "git-ssh-auth"]) {
      await assertRejects(
        () => Deno.lstat(join(linked, name)),
        Deno.errors.NotFound,
      );
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("a host bin signer conflict preserves the user's signer and still installs SSH auth", async () => {
  const home = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  try {
    const uid = await signingProcessOwner(home);
    const bin = join(home, ".local/bin");
    const signer = join(bin, "git-ssh-sign");
    const userWrapper = "#!/bin/sh\n# User wrapper\n";
    await Deno.mkdir(bin, { recursive: true });
    await Deno.writeTextFile(signer, userWrapper, { mode: 0o700 });
    const warnings: string[] = [];
    const directory = await installSigning(
      home,
      "host",
      uid,
      (warning: string) => warnings.push(warning),
    );
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0].includes(signer), true);
    assertEquals(await Deno.readTextFile(signer), userWrapper);
    assertEquals(
      await Deno.readTextFile(join(directory.path, "git-ssh-sign")),
      renderGitSigningWrapper("host"),
    );
    assertEquals(
      await Deno.readTextFile(join(bin, "git-ssh-auth")),
      renderGitSshAuthWrapper("host"),
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
