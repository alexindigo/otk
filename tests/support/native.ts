// SPDX-License-Identifier: LGPL-3.0-only
import { resolve } from "@std/path";
import { nativeCommand } from "./native-environment.ts";

/** One native fixture selection, shared by processes, readiness and package caches. */
const nativeSelector = "OTK_TEST_OPENCODE";
export const nativeBinary = Deno.env.get(nativeSelector) ??
  "/usr/local/bin/opencode";
export const selectedNativeEnvironment = { [nativeSelector]: nativeBinary };

async function probeVersion(binary: string): Promise<Deno.CommandOutput> {
  // V2 can initialize its database even for a read-only CLI flag.
  const root = await Deno.makeTempDir({ prefix: "native-version-" });
  try {
    return await nativeCommand(
      binary.includes("/") ? resolve(binary) : binary,
      {
        args: ["--version"],
        cwd: root,
        env: { HOME: root, TMPDIR: root },
        signal: AbortSignal.timeout(15_000),
      },
    ).output();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const result = await probeVersion(nativeBinary);
export const nativeVersion = new TextDecoder().decode(result.stdout).trim()
  .replace(/^opencode v/, "");
export const nativeKind = nativeVersion.startsWith("2.")
  ? "opencode-v2-server"
  : "opencode-v1";
if (!result.success || !/^[12]\.\d+\.\d+$/.test(nativeVersion)) {
  throw new Error(
    `Invalid native fixture version from ${nativeBinary}: ${nativeVersion}\n${
      new TextDecoder().decode(result.stderr)
    }`,
  );
}
if (import.meta.main) console.log(nativeVersion);
