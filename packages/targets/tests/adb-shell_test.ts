// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { renderAdbCliWrapper } from "../adb-wrapper.ts";

for (const scenario of ["decoder", "duplex", "eof", "early-exit"]) {
  Deno.test(`Python shell-v2 nonblocking multiplexing: ${scenario}`, async () => {
    const root = await Deno.makeTempDir({ prefix: "adb-shell-" });
    try {
      const wrapper = root + "/adb.py";
      await Deno.writeTextFile(wrapper, renderAdbCliWrapper());
      const result = await new Deno.Command("timeout", {
        args: [
          "40s",
          "python3",
          new URL("./fixtures/adb-shell.py", import.meta.url).pathname,
          wrapper,
          scenario,
        ],
        env: { TMPDIR: root },
        stdin: "null",
      }).output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
      assertEquals(
        new TextDecoder().decode(result.stdout),
        scenario + " passed\n",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}
