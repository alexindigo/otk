// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  Context,
  InstanceID,
  PipeInput,
  Process,
} from "@otk/contract";
import { CodexAdapter } from "../../adapter.ts";
import { wrapTranscriptInvariants } from "../transcript-invariants.ts";
import { recorder } from "../fixture.ts";

/** Runs the real `codex` from PATH as a container place would. */
export function realPlace(codexHome: string) {
  const children: Deno.ChildProcess[] = [];
  function pipe({ argv, cwd }: PipeInput, { signal }: Call) {
    const child = new Deno.Command(argv[0], {
      args: argv.slice(1),
      cwd,
      env: { CODEX_HOME: codexHome },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      signal,
    }).spawn();
    children.push(child);
    return Promise.resolve({
      handle: String(child.pid),
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
    });
  }
  const process = { pipe } as Pick<Process, "pipe"> as Process;
  return {
    children,
    pipe,
    environment: { id: "real", epoch: 1, facets: { process } },
  };
}

/** The adapter with every report checked and kept. */
export function realAdapter() {
  const reports = recorder();
  const context: Context = {
    instanceID: "real" as InstanceID,
    report: wrapTranscriptInvariants(reports.report),
    log: ({ text }) => console.log(`log: ${text}`),
  };
  return { ...reports, adapter: new CodexAdapter(context) };
}
