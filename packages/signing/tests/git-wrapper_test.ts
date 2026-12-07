// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { renderGitSigningWrapper } from "../git-wrapper.ts";

Deno.test("wrapper delegates Git verification verbs and rejects unrecognized operations", async () => {
  const root = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  try {
    await Deno.writeTextFile(
      join(root, "wrapper"),
      renderGitSigningWrapper("host"),
    );
    await Deno.writeTextFile(
      join(root, "ssh-keygen"),
      "#!/bin/sh\nprintf '%s\\n' \"$@\"\n",
      { mode: 0o700 },
    );
    const run = function command(...args: string[]) {
      return new Deno.Command("/bin/sh", {
        args: [join(root, "wrapper"), ...args],
        env: { HOME: root, PATH: root, TMPDIR: root },
        clearEnv: true,
      }).output();
    };
    for (const verb of ["verify", "find-principals", "check-novalidate"]) {
      const out = await run("-Y", verb, "-n", "git");
      assertEquals(out.code, 0);
      assertEquals(
        new TextDecoder().decode(out.stdout),
        `-Y\n${verb}\n-n\ngit\n`,
      );
    }
    assertEquals((await run("-t", "ed25519")).code, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
