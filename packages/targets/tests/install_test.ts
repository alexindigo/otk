// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { join } from "@std/path";
import {
  captureOwnedFile,
  captureOwnedSocket,
  createOwnedFileRemover,
  generateBrokerToken,
  installTargets,
  installTargetsWrapper,
  isManagedTargetsWrapper,
  renderTargetsCliWrapper,
  renderTargetsLaunchShim,
  targetSocketName,
  targetsWrapperMarker,
  targetsWrapperMarkerPrefix,
  withBrokerMetadataLock,
  writeBrokerMetadata,
} from "../mod.ts";

Deno.test("isManagedTargetsWrapper accepts prefix-stable and legacy OTK markers and rejects custom files", () => {
  assert(
    isManagedTargetsWrapper(
      `#!/usr/bin/env python3\n${targetsWrapperMarker}\n`,
    ),
  );
  assert(
    isManagedTargetsWrapper(
      `#!/usr/bin/env python3\n${targetsWrapperMarkerPrefix} (v9)\n`,
    ),
  );
  assert(
    isManagedTargetsWrapper("#!/usr/bin/env python3\n# otk-target-cli-v1\n"),
  );
  assert(!isManagedTargetsWrapper("#!/bin/sh\necho custom\n"));
  assert(!isManagedTargetsWrapper(""));
});

Deno.test("targetSocketName and generateBrokerToken produce unpredictable identifiers", () => {
  const a = targetSocketName();
  const b = targetSocketName();
  assertMatch(a, /^b-[0-9a-f]{10}$/);
  assertMatch(b, /^b-[0-9a-f]{10}$/);
  assertNotEquals(a, b);

  const t1 = generateBrokerToken();
  const t2 = generateBrokerToken();
  assertMatch(t1, /^[0-9a-f]{64}$/);
  assertMatch(t2, /^[0-9a-f]{64}$/);
  assertNotEquals(t1, t2);
});

Deno.test("renderTargetsCliWrapper streams sync with chunked encoding and zero BytesIO buffering", () => {
  const source = renderTargetsCliWrapper();
  assert(!source.includes("BytesIO"));
  assert(source.includes("Transfer-Encoding"));
  assert(source.includes("chunked"));
  assert(source.includes('mode="w|"'));
  assert(source.includes("broker.json"));
  assert(source.includes("/jobs/{jid}/cancel"));
});

Deno.test("installTargets creates socket directory, marker, validates tree, and installs/upgrades otk-target atomically", async () => {
  const home = await Deno.makeTempDir({ prefix: "otk-targets-home-" });
  try {
    const first = await installTargets(home);
    assertEquals(
      first.socketPath,
      join(home, ".local/share/otk-targets/broker.sock"),
    );
    assertEquals(
      first.brokerPath,
      join(home, ".local/share/otk-targets/broker.json"),
    );
    assertEquals(first.cliPath, join(home, ".local/bin/otk-target"));
    await first.validate();

    const body = await Deno.readTextFile(first.cliPath);
    assertEquals(body.split("\n")[1], targetsWrapperMarker);
    assert(body.split("\n")[1].startsWith(targetsWrapperMarkerPrefix));
    assertEquals(body, renderTargetsCliWrapper());
    const stat = await Deno.lstat(first.cliPath);
    assertEquals(stat.mode! & 0o777, 0o700);

    // Idempotent second call.
    const second = await installTargets(home);
    assertEquals(second.path, first.path);
    assertEquals(second.socketPath, first.socketPath);
    assertEquals(second.brokerPath, first.brokerPath);
    assertEquals(second.cliPath, first.cliPath);

    // Older prefix-matched and legacy OTK wrappers upgrade cleanly in place.
    for (
      const older of [
        `#!/usr/bin/env python3\n${targetsWrapperMarkerPrefix} (v0)\nprint("old")\n`,
        `#!/usr/bin/env python3\n${targetsWrapperMarkerPrefix} (v1)\nprint("v1")\n`,
        '#!/usr/bin/env python3\n# otk-target-cli-v1\nprint("legacy")\n',
      ]
    ) {
      await Deno.writeTextFile(first.cliPath, older);
      await installTargets(home);
      assertEquals(
        await Deno.readTextFile(first.cliPath),
        renderTargetsCliWrapper(),
      );
    }

    // Non-OTK file at ~/.local/bin/otk-target is rejected rather than clobbered.
    await Deno.writeTextFile(first.cliPath, "#!/bin/sh\necho custom\n");
    await assertRejects(() => installTargets(home), Error, "non-OTK");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("installTargetsWrapper enforces owner check on fresh writes", async () => {
  const root = await Deno.makeTempDir({ prefix: "otk-targets-owner-" });
  try {
    const freshPath = join(root, "otk-target");
    const ownStat = await Deno.lstat(root);
    const wrongUid = (ownStat.uid ?? 0) + 1;
    await assertRejects(
      () => installTargetsWrapper(freshPath, wrongUid),
      Error,
      "owner mismatch",
    );
    // The mismatched fresh file was cleaned up on failure.
    let exists = true;
    try {
      await Deno.lstat(freshPath);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) exists = false;
      else throw error;
    }
    assertEquals(exists, false);

    // Passing the actual owner UID succeeds.
    await installTargetsWrapper(freshPath, ownStat.uid ?? undefined);
    const stat = await Deno.lstat(freshPath);
    assertEquals(stat.uid, ownStat.uid);
    assertEquals(stat.mode! & 0o777, 0o700);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("writeBrokerMetadata stages 0600 broker.json atomically and captureOwnedFile/Socket guard dev/ino on cleanup", async () => {
  const root = await Deno.makeTempDir({ prefix: "otk-targets-stage-" });
  const home = join(root, "home");
  const staging = join(root, "otk");
  try {
    await Deno.mkdir(home, { recursive: true });
    await Deno.mkdir(staging, { mode: 0o700 });
    const dir = await installTargets(home);
    const token = generateBrokerToken();
    const sockName = targetSocketName();

    const removeBroker = await writeBrokerMetadata(
      dir,
      { v: 1, transport: "unix", path: sockName, token },
      staging,
    );
    const metaStat = await Deno.lstat(dir.brokerPath);
    assertEquals(metaStat.mode! & 0o777, 0o600);
    const parsed = JSON.parse(await Deno.readTextFile(dir.brokerPath));
    assertEquals(parsed, { v: 1, transport: "unix", path: sockName, token });

    // Replacing broker.json with a newer file prevents the old lease's cleanup from deleting it.
    const nextToken = generateBrokerToken();
    const removeNext = await writeBrokerMetadata(
      dir,
      { v: 1, transport: "unix", path: sockName, token: nextToken },
      staging,
    );
    await removeBroker();
    const stillPresent = JSON.parse(await Deno.readTextFile(dir.brokerPath));
    assertEquals(stillPresent.token, nextToken);

    // Removing the current lease's owned file deletes it cleanly.
    await removeNext();
    let brokerExists = true;
    try {
      await Deno.lstat(dir.brokerPath);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) brokerExists = false;
      else throw error;
    }
    assertEquals(brokerExists, false);

    // captureOwnedSocket removes only the exact bound socket inode.
    const sockPath = join(dir.path, sockName);
    const listener = Deno.listen({ transport: "unix", path: sockPath });
    try {
      const removeSock = await captureOwnedSocket(sockPath, dir.validate);
      const removeFileCheck = await captureOwnedFile(
        join(dir.path, ".otk-owned"),
        dir.validate,
      );
      listener.close();
      await removeSock();
      let sockExists = true;
      try {
        await Deno.lstat(sockPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) sockExists = false;
        else throw error;
      }
      assertEquals(sockExists, false);
      // Do not invoke removeFileCheck on marker; verify validate still passes.
      assert(typeof removeFileCheck === "function");
      await dir.validate();
    } finally {
      try {
        listener.close();
      } catch {
        // Already closed.
      }
    }

    // Tampering with the marker fails directory.validate().
    await Deno.writeTextFile(join(dir.path, ".otk-owned"), "tampered\n");
    await assertRejects(() => dir.validate(), Error, "marker conflict");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("renderTargetsLaunchShim execs $HOME/.local/bin/otk-target live and fails gracefully if absent", async () => {
  const root = await Deno.makeTempDir({ prefix: "otk-targets-shim-" });
  const home = join(root, "home");
  const shim = join(root, "otk-target");
  const decoder = new TextDecoder();
  try {
    await Deno.mkdir(home, { recursive: true });
    await Deno.writeTextFile(shim, renderTargetsLaunchShim(), { mode: 0o755 });

    // Missing ~/.local/bin/otk-target fails gracefully with exit 127.
    const missing = await new Deno.Command(shim, {
      args: ["list"],
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      clearEnv: true,
    }).output();
    assertEquals(missing.code, 127);
    assert(
      decoder.decode(missing.stderr).includes("CLI not installed"),
    );

    // Installing ~/.local/bin/otk-target activates immediately via the same shim.
    const bin = join(home, ".local/bin");
    const cli = join(bin, "otk-target");
    await Deno.mkdir(bin, { recursive: true });
    await Deno.writeTextFile(
      cli,
      '#!/bin/sh\nprintf "v1:%s\\n" "$*"\n',
      { mode: 0o700 },
    );
    const v1 = await new Deno.Command(shim, {
      args: ["exec", "vm-1", "--", "echo", "hi"],
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      clearEnv: true,
    }).output();
    assertEquals(v1.code, 0);
    assertEquals(decoder.decode(v1.stdout), "v1:exec vm-1 -- echo hi\n");

    // Updating ~/.local/bin/otk-target takes effect live with zero shim change.
    await Deno.writeTextFile(
      cli,
      '#!/bin/sh\nprintf "v2:%s\\n" "$*"\nexit 42\n',
      { mode: 0o700 },
    );
    const v2 = await new Deno.Command(shim, {
      args: ["status", "vm-1"],
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      clearEnv: true,
    }).output();
    assertEquals(v2.code, 42);
    assertEquals(decoder.decode(v2.stdout), "v2:status vm-1\n");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("writeBrokerMetadata captures staged inode before rename and serializes concurrent publications", async () => {
  const root = await Deno.makeTempDir({ prefix: "otk-targets-race-" });
  const home = join(root, "home");
  const staging = join(root, "otk");
  try {
    await Deno.mkdir(home, { recursive: true });
    await Deno.mkdir(staging, { mode: 0o700 });
    const dir = await installTargets(home);
    const sockA = targetSocketName();
    const sockB = targetSocketName();
    const tokenA = generateBrokerToken();
    const tokenB = generateBrokerToken();

    // 1. Pre-rename inode capture: if another publisher overwrites broker.json immediately
    // after Deno.rename completes, the first lease's cleanup still holds its own staged
    // inode and MUST NOT delete the newer broker.json.
    const originalRename = Deno.rename;
    let injected = false;
    Deno.rename = async (oldPath, newPath) => {
      await originalRename(oldPath, newPath);
      if (!injected && String(newPath) === dir.brokerPath) {
        injected = true;
        const competitor = join(staging, ".broker-competitor.json");
        await Deno.writeTextFile(
          competitor,
          JSON.stringify({
            v: 1,
            transport: "unix",
            path: sockB,
            token: tokenB,
          }) + "\n",
          { createNew: true, mode: 0o600 },
        );
        await originalRename(competitor, dir.brokerPath);
      }
    };
    let removeA!: () => Promise<void>;
    try {
      removeA = await writeBrokerMetadata(
        dir,
        { v: 1, transport: "unix", path: sockA, token: tokenA },
        staging,
      );
    } finally {
      Deno.rename = originalRename;
    }
    assertEquals(injected, true);
    await removeA();
    const surviving = JSON.parse(await Deno.readTextFile(dir.brokerPath));
    assertEquals(surviving.token, tokenB);

    // 2. Per-directory serialization: a second concurrent writeBrokerMetadata targeting the
    // same broker.json waits until the first publication completes.
    let releaseFirstValidate!: () => void;
    let enteredFirstValidate!: () => void;
    const firstValidateEntered = new Promise<void>((resolve) => {
      enteredFirstValidate = resolve;
    });
    const firstValidateGate = new Promise<void>((resolve) => {
      releaseFirstValidate = resolve;
    });
    let firstValidateCount = 0;
    let secondValidateStarted = false;

    const slowDir = {
      ...dir,
      async validate() {
        await dir.validate();
        firstValidateCount++;
        if (firstValidateCount === 1) {
          enteredFirstValidate();
          await firstValidateGate;
        }
      },
    };
    const secondDir = {
      ...dir,
      async validate() {
        secondValidateStarted = true;
        await dir.validate();
      },
    };

    const token1 = generateBrokerToken();
    const token2 = generateBrokerToken();
    const pub1 = writeBrokerMetadata(
      slowDir,
      { v: 1, transport: "unix", path: sockA, token: token1 },
      staging,
    );
    await firstValidateEntered;
    const pub2 = writeBrokerMetadata(
      secondDir,
      { v: 1, transport: "unix", path: sockB, token: token2 },
      staging,
    );
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(
      secondValidateStarted,
      false,
      "second concurrent writeBrokerMetadata must wait for first publication lock",
    );
    releaseFirstValidate();
    const [remove1, remove2] = await Promise.all([pub1, pub2]);
    assertEquals(secondValidateStarted, true);
    const published = JSON.parse(await Deno.readTextFile(dir.brokerPath));
    assertEquals(published.token, token2);

    // Closing the superseded lease leaves the second lease's broker.json intact.
    await remove1();
    const stillPublished = JSON.parse(await Deno.readTextFile(dir.brokerPath));
    assertEquals(stillPublished.token, token2);
    await remove2();

    // 3. Direct unit check of withBrokerMetadataLock & createOwnedFileRemover.
    const order: string[] = [];
    let releaseLockGate!: () => void;
    const lockGate = new Promise<void>((r) => {
      releaseLockGate = r;
    });
    const firstLock = withBrokerMetadataLock(dir.brokerPath, async () => {
      order.push("a:start");
      await lockGate;
      order.push("a:end");
    });
    const secondLock = withBrokerMetadataLock(dir.brokerPath, () => {
      order.push("b:run");
      return Promise.resolve();
    });
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(order, ["a:start"]);
    releaseLockGate();
    await Promise.all([firstLock, secondLock]);
    assertEquals(order, ["a:start", "a:end", "b:run"]);

    const directPath = join(dir.path, "owned-direct.json");
    await Deno.writeTextFile(directPath, "{}\n", { mode: 0o600 });
    const directStat = await Deno.lstat(directPath);
    const removeDirect = createOwnedFileRemover(
      directPath,
      directStat,
      dir.validate,
    );
    await removeDirect();
    let directExists = true;
    try {
      await Deno.lstat(directPath);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) directExists = false;
      else throw error;
    }
    assertEquals(directExists, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
