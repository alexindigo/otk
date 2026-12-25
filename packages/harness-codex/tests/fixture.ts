// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Context,
  InstanceID,
  Process,
  ReportPort,
  RequestsReport,
  SessionsReport,
  StatusReport,
  TranscriptReport,
} from "@otk/contract";
import { CodexAdapter } from "../adapter.ts";
import { type Reply, ScriptedServer } from "./server.ts";

export const call = { signal: new AbortController().signal };

export type Observed =
  | { kind: "status"; value: StatusReport }
  | { kind: "sessions"; value: SessionsReport }
  | { kind: "transcript"; value: TranscriptReport }
  | { kind: "requests"; value: RequestsReport }
  | { kind: "open" | "close" | "projects" };

/** Keeps every report in order and wakes whoever waits for one. */
export function recorder() {
  const observed: Observed[] = [];
  let arrival = Promise.withResolvers<void>();
  function add(event: Observed) {
    observed.push(structuredClone(event));
    arrival.resolve();
    arrival = Promise.withResolvers<void>();
  }
  const report: ReportPort = {
    open() {
      add({ kind: "open" });
      return { stream: "stream" };
    },
    close: () => add({ kind: "close" }),
    status: (value) => add({ kind: "status", value }),
    sessions: (value) => add({ kind: "sessions", value }),
    transcript: (value) => add({ kind: "transcript", value }),
    requests: (value) => add({ kind: "requests", value }),
    projects: () => add({ kind: "projects" }),
  };
  return {
    observed,
    report,
    async until(ready: () => boolean) {
      while (!ready()) await arrival.promise;
    },
    states: () =>
      observed.flatMap((event) =>
        event.kind === "status" && event.value.state ? [event.value.state] : []
      ),
  };
}

export function fixture(
  replies: Record<string, Reply> = {},
  context: Partial<Context> = {},
) {
  const server = new ScriptedServer(replies);
  const reports = recorder();
  const logs: string[] = [];
  const adapter = new CodexAdapter({
    instanceID: "codex" as InstanceID,
    report: reports.report,
    log: ({ text }) => logs.push(text),
    ...context,
  });
  const process = {
    pipe: (_input, { signal }) => server.pipe(signal),
  } as Pick<Process, "pipe"> as Process;
  return {
    ...reports,
    server,
    adapter,
    logs,
    start: () =>
      adapter.start({
        environment: { id: "place", epoch: 1, facets: { process } },
        settings: {},
      }, call),
  };
}
