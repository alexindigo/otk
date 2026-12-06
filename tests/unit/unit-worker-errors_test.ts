// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes } from "@std/assert";
import { observeUnitOutput } from "../../scripts/tests/unit.ts";

Deno.test("unit output detection preserves both colored and split diagnostics", async () => {
  for (
    const [lines, expected] of [
      [
        ["test ...\x1b[31merr", "or\x1b[0m: Uncaught (in ", 'worker "digest")'],
        true,
      ],
      [["Warning: test worker restarted\n", "ok | 1 passed | 0 failed"], false],
    ] as const
  ) {
    const encoder = new TextEncoder(), forwarded: Uint8Array[] = [];
    const source = ReadableStream.from(
      lines.map((line) => encoder.encode(line)),
    );
    const output = new WritableStream<Uint8Array>({
      write: (chunk) => {
        forwarded.push(chunk);
      },
    });
    assertEquals(await observeUnitOutput(source, output), expected);
    const decoder = new TextDecoder();
    assertEquals(
      forwarded.map((chunk) => decoder.decode(chunk)).join(""),
      lines.join(""),
    );
  }
});

Deno.test("unit runner fails a real worker crash even when the test recovers", async () => {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-run",
      "scripts/tests/unit.ts",
      "tests/fixtures/unit/uncaught-worker.ts",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  const stdout = decoder.decode(result.stdout);
  const stderr = decoder.decode(result.stderr);
  assertStringIncludes(stdout + stderr, "1 passed");
  assertStringIncludes(stdout + stderr, "unit-gate-canary");
  assertStringIncludes(stderr, "Deno reported an uncaught worker error");
  assertEquals(result.code, 1);
});
