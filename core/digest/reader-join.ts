// SPDX-License-Identifier: LGPL-3.0-only

/** A10: a non-cooperative isolate must not keep an instance from stopping. */
export async function joinReaderWorker(
  stopped: Promise<void>,
  worker: Pick<Worker, "terminate">,
  timeoutMs = 10_000,
): Promise<"joined" | "terminated"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<"terminated">(function atDeadline(resolve) {
      timer = setTimeout(resolve, timeoutMs, "terminated");
    });
    const result = await Promise.race([
      stopped.then(function joined() {
        return "joined" as const;
      }),
      deadline,
    ]);
    if (result === "terminated") worker.terminate();
    return result;
  } catch (error) {
    worker.terminate();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
