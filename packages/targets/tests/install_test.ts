// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  installTargets,
  isManagedTargetsWrapper,
  renderTargetsCliWrapper,
  renderTargetsLaunchShim,
  targetsWrapperMarker,
  targetsWrapperMarkerPrefix,
} from "../mod.ts";

Deno.test("isManagedTargetsWrapper accepts prefix-stable and legacy OTK markers and rejects custom files", () => {
  assert(
    isManagedTargetsWrapper(
      `#!/usr/bin/env python3\n${targetsWrapperMarker}\n`,
    ),
  );
  assert(
    isManagedTargetsWrapper(
      `#!/usr/bin/env python3\n${targetsWrapperMarkerPrefix} (v2)\n`,
    ),
  );
  assert(
    isManagedTargetsWrapper("#!/usr/bin/env python3\n# otk-target-cli-v1\n"),
  );
  assert(!isManagedTargetsWrapper("#!/bin/sh\necho custom\n"));
  assert(!isManagedTargetsWrapper(""));
});

Deno.test("installTargets creates socket directory and installs/upgrades otk-target atomically", async () => {
  const home = await Deno.makeTempDir({ prefix: "otk-targets-home-" });
  try {
    const first = await installTargets(home);
    assertEquals(
      first.socketPath,
      join(home, ".local/share/otk-targets/broker.sock"),
    );
    assertEquals(first.cliPath, join(home, ".local/bin/otk-target"));
    const body = await Deno.readTextFile(first.cliPath);
    assertEquals(body.split("\n")[1], targetsWrapperMarker);
    assert(body.split("\n")[1].startsWith(targetsWrapperMarkerPrefix));
    assertEquals(body, renderTargetsCliWrapper());
    const stat = await Deno.lstat(first.cliPath);
    assertEquals(stat.mode! & 0o777, 0o700);

    // Idempotent second call.
    const second = await installTargets(home);
    assertEquals(second, first);

    // Older prefix-matched and legacy OTK wrappers upgrade cleanly in place.
    for (
      const older of [
        `#!/usr/bin/env python3\n${targetsWrapperMarkerPrefix} (v0)\nprint("old")\n`,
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
