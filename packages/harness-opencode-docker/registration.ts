// SPDX-License-Identifier: LGPL-3.0-only
import { dirname } from "@std/path";
import { setTimeout as delay } from "node:timers/promises";
import { OPENCODE_VERSION } from "./templates.ts";

export async function removeFile(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

export async function writePrivate(
  path: string,
  text: string,
  mode = 0o600,
): Promise<void> {
  const temp = await Deno.makeTempFile({
    dir: dirname(path),
    prefix: ".write-",
  });
  try {
    await Deno.writeTextFile(temp, text);
    await Deno.chmod(temp, mode);
    await Deno.rename(temp, path);
  } finally {
    await removeFile(temp);
  }
}

export async function register(
  path: string,
  url: string,
  password: string,
  signal: AbortSignal,
  timeout: number,
  fetcher: typeof fetch,
): Promise<void> {
  const deadline = performance.now() + timeout;
  const authorization = `Basic ${btoa(`opencode:${password}`)}`;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const request = AbortSignal.any([
      signal,
      AbortSignal.timeout(
        Math.max(1, Math.min(1000, Math.ceil(deadline - performance.now()))),
      ),
    ]);
    const response = await fetcher(`${url}/api/info`, {
      headers: { authorization },
      signal: request,
      redirect: "error",
    }).catch(() => undefined);
    if (response?.ok) {
      const info = await response.json().catch(() => undefined);
      if (
        typeof info?.version === "string" && info.version !== OPENCODE_VERSION
      ) {
        throw new Error(`Container opencode must be ${OPENCODE_VERSION}`);
      }
      if (
        info?.version === OPENCODE_VERSION && Number.isSafeInteger(info.pid) &&
        info.pid > 0
      ) {
        signal.throwIfAborted();
        // Foreground V2 doesn't publish an ID. As with --service, this
        // registration owns a fresh UUID. Stock discovery probes version/PID.
        await writePrivate(
          path,
          JSON.stringify({
            id: crypto.randomUUID(),
            version: info.version,
            url,
            pid: info.pid,
            password,
          }),
        );
        return;
      }
    } else {
      await response?.body?.cancel();
    }
    await delay(
      Math.max(1, Math.min(250, deadline - performance.now())),
      undefined,
      { signal },
    );
  }
  throw new Error(`Timed out waiting for opencode at ${url}/api/info`);
}
