// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import { tempDir, test } from "../../../tests/support/resources.ts";

test("FIFO home entries are refused in an isolated child with a waiting timeout", async () => {
  const root = await tempDir("provider-fifo-");
  const made = await new Deno.Command("/usr/bin/mkfifo", {
    args: [`${root}/.claude.json`],
  }).output();
  assert(made.success);
  const module = new URL("../provider-usage.ts", import.meta.url).href;
  const child = await new Deno.Command(Deno.execPath(), {
    args: [
      "eval",
      `
      import { readProviderHomeFile } from ${JSON.stringify(module)};
      const files = { local: ({path}) => Promise.resolve({path}), shared: () => Promise.resolve({}) };
      const result = await readProviderHomeFile(${
        JSON.stringify(root)
      }, files, ".claude.json", new AbortController().signal);
      if (result !== undefined) throw new Error("FIFO was not refused");
    `,
    ],
    signal: AbortSignal.timeout(10_000),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(child.success, new TextDecoder().decode(child.stderr));
});
