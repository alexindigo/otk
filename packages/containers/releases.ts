// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { createHash } from "node:crypto";
import { join } from "@std/path";
import type { DockerConfig } from "./config.ts";
import type { ReleaseArtifact } from "./template.ts";

export interface ReleaseFiles {
  opencode: string;
  claude?: string;
}

async function httpsDownload(
  url: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  let next = new URL(url);
  for (let hops = 0; hops < 10 && next.protocol === "https:"; hops++) {
    const response = await fetcher(next, { redirect: "manual", signal });
    if (response.ok && response.body) return response.body;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      next = new URL(location, next);
    } else throw new Error(`HTTP ${response.status}`);
  }
  throw new Error("Invalid HTTPS redirect chain");
}

async function download(
  artifact: ReleaseArtifact,
  name: string,
  path: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<void> {
  const hash = createHash("sha256");
  try {
    const body = await httpsDownload(artifact.url, fetcher, signal);
    const output = await Deno.open(path, {
      createNew: true,
      write: true,
      mode: 0o600,
    });
    await body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          hash.update(chunk);
          controller.enqueue(chunk);
        },
      }),
    ).pipeTo(output.writable, { signal });
  } catch (error) {
    signal.throwIfAborted();
    // Download URLs (including redirects) can contain private query values.
    throw new Error(`Could not download ${name} ${artifact.version}`, {
      cause: error,
    });
  }
  if (hash.digest("hex") !== artifact.sha256) {
    throw new Error(`SHA-256 mismatch for ${name} ${artifact.version}`);
  }
}

async function unpackOpencode(
  archive: string,
  path: string,
  signal: AbortSignal,
): Promise<void> {
  const output = await Deno.open(path, {
    createNew: true,
    write: true,
    mode: 0o600,
  });
  using file = output;
  // Only copy the named release member's contents. Do not let tar create files
  // or links on the host, even from a user-specified archive with a matching pin.
  const tar = new Deno.Command("tar", {
    args: ["-xzf", archive, "-O", "--", "opencode"],
    stdout: "piped",
    stderr: "null",
    signal,
  }).spawn();
  const [status] = await Promise.all([
    tar.status,
    tar.stdout.pipeTo(file.writable, { signal }),
  ]);
  if (!status.success || !(await Deno.stat(path)).size) {
    throw new Error(
      "Could not extract opencode from the verified release archive",
    );
  }
}

/** Publish the verified pair together; an interrupted download cannot become a hit. */
export async function ensureReleases(
  config:
    & Pick<DockerConfig, "claude" | "releases">
    & Required<Pick<DockerConfig, "opencode">>,
  signal: AbortSignal,
  fetcher = fetch,
): Promise<ReleaseFiles> {
  const { opencode, claude, releases } = config;
  const versionDirectory = join(
    releases,
    `${opencode.version}-${claude?.version ?? "none"}`,
  );
  const files = (root: string): ReleaseFiles => ({
    opencode: join(root, "opencode"),
    ...(claude ? { claude: join(root, "claude") } : {}),
  });
  const manifest = JSON.stringify({
    opencode: opencode.sha256,
    claude: claude?.sha256,
  });
  const directory = await releaseDirectory(versionDirectory, manifest);
  const hit = async (): Promise<boolean> => {
    const stat = await Deno.lstat(directory).catch((error: unknown) => {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    });
    if (!stat) return false;
    if (
      !stat.isDirectory ||
      await Deno.readTextFile(join(directory, "sha256.json")) !== manifest
    ) {
      throw new Error(
        "Release cache checksum pins differ from the selected template",
      );
    }
    for (const path of Object.values(files(directory))) {
      const entry = await Deno.lstat(path);
      if (!entry.isFile || !entry.size || (entry.mode! & 0o777) !== 0o555) {
        throw new Error("Release cache must contain read-only executables");
      }
    }
    return true;
  };
  if (await hit()) return files(directory);
  await Deno.mkdir(releases, { recursive: true });
  const staging = await Deno.makeTempDir({ dir: releases, prefix: ".fetch-" });
  let published = false;
  try {
    const ready = files(staging);
    const archive = join(staging, "opencode.tar.gz");
    await download(opencode, "opencode", archive, fetcher, signal);
    await unpackOpencode(archive, ready.opencode, signal);
    await Deno.remove(archive);
    if (claude) {
      await download(claude, "Claude Code", ready.claude!, fetcher, signal);
    }
    for (const path of Object.values(ready)) await Deno.chmod(path, 0o555);
    await Deno.writeTextFile(join(staging, "sha256.json"), manifest, {
      mode: 0o444,
    });
    await Deno.chmod(staging, 0o555);
    signal.throwIfAborted();
    try {
      await Deno.rename(staging, directory);
      published = true;
    } catch (error) {
      if (!await hit()) throw error;
    }
    return files(directory);
  } finally {
    if (!published) {
      await Deno.chmod(staging, 0o700);
      await Deno.remove(staging, { recursive: true });
    }
  }
}

/** Keep old pins available to other profiles even when a version is re-pinned. */
async function releaseDirectory(
  versionDirectory: string,
  manifest: string,
): Promise<string> {
  try {
    if (!(await Deno.lstat(versionDirectory)).isDirectory) {
      return versionDirectory;
    }
    const current = await Deno.readTextFile(
      join(versionDirectory, "sha256.json"),
    );
    if (current !== manifest) {
      const pins = parseJson<Partial<ReleaseFiles>>(current);
      if (
        /^[a-f0-9]{64}$/.test(pins?.opencode ?? "") &&
        (pins.claude === undefined || /^[a-f0-9]{64}$/.test(pins.claude))
      ) {
        return `${versionDirectory}-${
          createHash("sha256").update(manifest).digest("hex")
        }`;
      }
    }
  } catch (error) {
    if (
      !(error instanceof Deno.errors.NotFound || error instanceof SyntaxError)
    ) throw error;
  }
  return versionDirectory;
}
