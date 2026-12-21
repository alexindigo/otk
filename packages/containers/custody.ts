// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { isAbsolute, join } from "@std/path";
import { type DockerEnvironment, dockerLocations } from "./config.ts";
import { removeFile } from "./registration.ts";

const filename = "custody.json";
type Custody = "absent" | "unbound" | "foreign" | "owned";

async function directory(path: string): Promise<boolean> {
  try {
    return (await Deno.lstat(path)).isDirectory;
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) return false;
    throw cause;
  }
}

export async function legacyOtherCustody(
  statePath: string,
  env: DockerEnvironment,
): Promise<Custody> {
  const { data } = dockerLocations("other", env);
  try {
    const root = await Deno.lstat(data);
    if (!root.isDirectory) return "unbound";
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) return "absent";
    throw cause;
  }
  const control = join(data, "otk");
  if (!await directory(control)) return "unbound";
  const path = join(control, filename);
  try {
    const stat = await Deno.lstat(path);
    if (!stat.isFile || (stat.mode! & 0o077) !== 0) return "unbound";
    const record = parseJson<{ schema?: unknown; state?: unknown } | null>(
      await Deno.readTextFile(path),
    );
    if (
      record?.schema !== 1 || typeof record.state !== "string" ||
      !isAbsolute(record.state)
    ) {
      return "unbound";
    }
    const expected = await Deno.realPath(statePath).catch((cause) => {
      if (cause instanceof Deno.errors.NotFound) return undefined;
      throw cause;
    });
    return record.state === expected ? "owned" : "foreign";
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound || cause instanceof SyntaxError) {
      return "unbound";
    }
    throw cause;
  }
}

/** Explicit one-time operator binding. No process or Podman operations. */
export async function bindLegacyOther(
  statePath: string,
  env: DockerEnvironment,
): Promise<void> {
  if (!isAbsolute(statePath) || !await directory(statePath)) {
    throw new Error("Expected an existing absolute OTK state directory");
  }
  const state = await Deno.realPath(statePath);
  const { data } = dockerLocations("other", env);
  const control = join(data, "otk");
  if (!await directory(data) || !await directory(control)) {
    throw new Error(
      "Legacy Other control directory is missing or not a real directory",
    );
  }
  const stage = await Deno.makeTempFile({ dir: control, prefix: ".custody-" });
  try {
    await Deno.writeTextFile(
      stage,
      JSON.stringify({ schema: 1, state }) + "\n",
    );
    using file = await Deno.open(stage, { write: true });
    await file.sync();
    try {
      await Deno.link(stage, join(control, filename));
    } catch (cause) {
      if (!(cause instanceof Deno.errors.AlreadyExists)) throw cause;
      switch (await legacyOtherCustody(state, env)) {
        case "owned":
          return;
        case "foreign":
          throw new Error(
            "Legacy Other already belongs to another OTK state directory",
          );
        default:
          throw new Error("Cannot verify the existing legacy Other binding");
      }
    }
    using dir = await Deno.open(control, { read: true });
    await dir.sync();
  } finally {
    await removeFile(stage);
  }
}
