// SPDX-License-Identifier: LGPL-3.0-only
import { stripVTControlCharacters } from "node:util";

/** Forward test output unchanged, checking Deno diagnostics across chunks. */
export async function observeUnitOutput(
  source: ReadableStream<Uint8Array>,
  output: WritableStream<Uint8Array>,
): Promise<boolean> {
  const decoder = new TextDecoder();
  let partial = "", failed = false;
  function observe(text: string, end = false): void {
    const joined = partial + text;
    const boundary = end ? joined.length : joined.lastIndexOf("\n") + 1;
    const complete = stripVTControlCharacters(joined.slice(0, boundary));
    failed ||= complete.includes("error: Uncaught (in worker ");
    partial = joined.slice(boundary);
  }
  const monitor = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      observe(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    flush() {
      observe(decoder.decode(), true);
    },
  });
  await source.pipeThrough(monitor).pipeTo(output, { preventClose: true });
  return failed;
}

export async function runUnitTests(args: readonly string[]): Promise<number> {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["task", "test", ...args],
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const [status, stdout, stderr] = await Promise.all([
    child.status,
    observeUnitOutput(child.stdout, Deno.stdout.writable),
    observeUnitOutput(child.stderr, Deno.stderr.writable),
  ]);
  if (stdout || stderr) {
    console.error("Unit run failed: Deno reported an uncaught worker error.");
    return status.code || 1;
  }
  return status.code;
}

if (import.meta.main) Deno.exit(await runUnitTests(Deno.args));
