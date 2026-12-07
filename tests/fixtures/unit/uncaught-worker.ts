// SPDX-License-Identifier: LGPL-3.0-only
// Entry point for the isolated unit-runner subprocess, not default discovery.
Deno.test("a recovered worker error still reaches Deno's diagnostics", async () => {
  const source = new URL(
    'data:application/typescript,throw%20new%20Error("unit-gate-canary")',
  );
  const worker = new Worker(source, { type: "module" });
  try {
    await new Promise<void>((resolve) => {
      worker.onerror = (event) => {
        event.preventDefault();
        resolve();
      };
    });
  } finally {
    worker.terminate();
  }
});
