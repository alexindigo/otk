// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { validateContainerPath } from "../config.ts";
import { launchAdbProgram, launchTargetsProgram } from "../targets.ts";

Deno.test("compute target container paths protect ~/.local/share/otk-targets and expose /usr/local/bin/otk-target", async () => {
  assertEquals(launchTargetsProgram, "/usr/local/bin/otk-target");
  assertEquals(launchAdbProgram, "/usr/local/bin/adb");
  const root = await Deno.makeTempDir({ prefix: "otk-container-targets-" });
  const home = join(root, "home");
  const targetsDir = join(home, ".local/share/otk-targets");
  await Deno.mkdir(targetsDir, { recursive: true });
  try {
    await assertRejects(
      () => validateContainerPath("mounts", targetsDir, home),
      Error,
      "compute target broker directory",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
