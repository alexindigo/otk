// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ChildProcess,
  spawn,
  type SpawnOptions,
} from "node:child_process";
import process from "node:process";
import { nativeFixtureEnv } from "./native-environment.ts";
import { bounded, resources } from "./resources.ts";

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-group, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

async function hasLiveMember(group: number): Promise<boolean> {
  // Signal 0 also sees zombies. Deno's restricted test runner disallows
  // direct /proc reads; use the fixture's existing Bash for this read only.
  if (!signalGroup(group, 0)) return false;
  const result = await new Deno.Command("/usr/bin/bash", {
    args: [
      "-c",
      // Read fields after the last closing parenthesis; comm can contain spaces
      // or parentheses. A process may go away while /proc is enumerated.
      "[[ -r /proc/self/stat ]] || exit 2\n" +
      "for file in /proc/[0-9]*/stat; do\n" +
      '  stat=$(<"$file") 2>/dev/null || continue\n' +
      '  IFS=" " read -r state parent pgrp rest <<< "${stat##*) }"\n' +
      '  [[ "$pgrp" == "$1" && "$state" != Z ]] && exit 0\n' +
      "done\n" +
      "exit 1",
      "process-group-state",
      String(group),
    ],
    clearEnv: true,
    stdout: "null",
    stderr: "piped",
  }).output();
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(`Cannot inspect test process group ${group}`, {
      cause: new TextDecoder().decode(result.stderr),
    });
  }
  return result.success;
}

/** The group remains owned after the leader exits; never infer group lifetime from exitCode. */
export function ownedProcess(
  command: string,
  args: string[],
  options: SpawnOptions,
) {
  const scope = resources();
  const child = spawn(command, args, {
    ...options,
    env: nativeFixtureEnv(options.env),
    detached: true,
  });
  const group = child.pid;
  let spawnError: Error | undefined;
  child.on("error", (error) => spawnError = error);
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve())
  );
  const joinExit = async () => {
    await closed; // ChildProcess has reported its exit and closed its stdio.
    if (!group) return;
    while (await hasLiveMember(group)) await pause();
  };
  const stop = scope.defer(`process group: ${command}`, async () => {
    if (group && signalGroup(group, "SIGTERM")) {
      const deadline = Date.now() + 2000;
      while (await hasLiveMember(group)) {
        if (Date.now() >= deadline) {
          signalGroup(group, "SIGKILL");
          break;
        }
        await pause();
      }
    }
    await bounded(`reap process group ${group}`, joinExit(), 2000);
    if (spawnError) throw spawnError;
  });
  return { child: child as ChildProcess, stop };
}
