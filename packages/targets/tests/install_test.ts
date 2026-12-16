// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  installTargets,
  renderTargetsCliWrapper,
  targetsWrapperMarker,
} from "../mod.ts";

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
    assertEquals(body, renderTargetsCliWrapper());
    const stat = await Deno.lstat(first.cliPath);
    assertEquals(stat.mode! & 0o777, 0o700);

    // Idempotent second call.
    const second = await installTargets(home);
    assertEquals(second, first);

    // Non-OTK file at ~/.local/bin/otk-target is rejected rather than clobbered.
    await Deno.writeTextFile(first.cliPath, "#!/bin/sh\necho custom\n");
    await assertRejects(() => installTargets(home), Error, "non-OTK");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
