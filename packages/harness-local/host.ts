// SPDX-License-Identifier: LGPL-3.0-only
import { type LocalFiles, localFiles } from "./files.ts";
import { type Forward, forward, type ForwardTarget } from "./forward.ts";
import { type LocalProcess, localProcess } from "./process.ts";

/** The local machine as seen by an adapter that runs its harness as a child process. */
export interface LocalHost {
  /** Private directory for adapter state; the default cwd of child processes. */
  readonly home: string;
  readonly process: LocalProcess;
  readonly files: LocalFiles;
  forward(target: ForwardTarget, signal?: AbortSignal): Promise<Forward>;
}

/** Builds a host rooted at an existing private directory (never `/`). */
export async function createLocalHost(homeDir: string): Promise<LocalHost> {
  const home = await Deno.realPath(homeDir);
  if (home === "/" || !(await Deno.stat(home)).isDirectory) {
    throw new TypeError("Expected a private directory");
  }
  return {
    home,
    process: localProcess(home),
    files: localFiles(home),
    forward,
  };
}

/** How an adapter obtains its host for one set of instance settings. */
export type HostFactory = (
  settings: Readonly<Record<string, unknown>>,
) => Promise<LocalHost>;

/** Default factory: the `home` setting, else `cwd`, names the private directory. */
export const hostForSettings: HostFactory = (settings) => {
  const home = [settings.home, settings.cwd].find((value) =>
    typeof value === "string" && value.length > 0
  );
  if (typeof home !== "string") {
    return Promise.reject(new TypeError("Missing home or cwd setting"));
  }
  return createLocalHost(home);
};
