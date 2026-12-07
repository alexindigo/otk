// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { announcedEndpoint } from "./bound-endpoint.ts";
import { nativeListeningURL } from "./native-announcement.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { ownedProcess } from "./process.ts";
import { waitFor } from "./opencode.ts";

/** Same stock executable and provider environment, no serving session DB. */
export async function startModelCatalogNative(
  directory: string,
  env: Record<string, string>,
  logPath: string,
) {
  const process = ownedProcess(nativeBinary, [
    "serve",
    "--hostname",
    "127.0.0.1",
    "--port",
    "0",
  ], {
    cwd: directory,
    env: { ...env, OPENCODE_DB: ":memory:" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = join(logPath, "model-catalog-native.log");
  for (const stream of [process.child.stdout!, process.child.stderr!]) {
    stream.on("data", (chunk) =>
      Deno.writeTextFileSync(log, chunk.toString(), {
        append: true,
      }));
  }
  try {
    const url = await announcedEndpoint(
      process.child,
      "stdout",
      (line) => nativeListeningURL(line, "opencode-v1"),
    );
    const headers = new Headers();
    if (env.OPENCODE_SERVER_PASSWORD) {
      const username = env.OPENCODE_SERVER_USERNAME ?? "opencode";
      const credentials = btoa(`${username}:${env.OPENCODE_SERVER_PASSWORD}`);
      headers.set("Authorization", `Basic ${credentials}`);
    }
    await waitFor(
      async () => {
        try {
          return await (await fetch(new URL("/global/health", url), {
            headers,
            signal: AbortSignal.timeout(5_000),
          })).json();
        } catch {
          return undefined;
        }
      },
      (health) => health?.healthy && health.version === nativeVersion,
      60_000,
    );
    return { url: url.origin, pid: process.child.pid!, stop: process.stop };
  } catch (error) {
    await process.stop();
    throw error;
  }
}
