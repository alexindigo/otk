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
import type { ObjectValue } from "../values.ts";
import { wrapTranscriptInvariants } from "./transcript-invariants.ts";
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

/** Held work, such as the next output update, runs when a test says so. */
export function heldWork() {
  const waiting = new Set<() => void>();
  return {
    defer(work: () => void) {
      waiting.add(work);
      return () => void waiting.delete(work);
    },
    get size() {
      return waiting.size;
    },
    run() {
      for (const work of [...waiting]) {
        waiting.delete(work);
        work();
      }
    },
  };
}

/** A scripted thread `th` that is already listed and starts turns on demand. */
export function threadReplies(
  extra: Record<string, Reply> = {},
): Record<string, Reply> {
  const thread = {
    id: "th",
    cwd: "/w",
    preview: "First prompt",
    createdAt: 1,
    updatedAt: 1,
  };
  const opened = {
    thread,
    model: "m1",
    modelProvider: "openai",
    reasoningEffort: "low",
  };
  let turns = 0;
  return {
    "thread/start": () => ({ ...opened, thread: { ...thread, id: "new" } }),
    "thread/resume": () => opened,
    "thread/name/set": () => ({}),
    "thread/list": ({ archived, includedThreadIds }) => ({
      data: archived ||
          (includedThreadIds as string[] | undefined)?.includes("th") === false
        ? []
        : [thread],
      nextCursor: null,
    }),
    "thread/turns/list": () => ({ data: [], nextCursor: null }),
    "turn/start": async ({ threadId }, child) => {
      const turn = { id: `t${++turns}`, status: "inProgress", items: [] };
      await child.notify("turn/started", { threadId, turn });
      return { turn };
    },
    "turn/steer": ({ expectedTurnId }) => ({ turnId: expectedTurnId }),
    "turn/interrupt": () => ({}),
    ...extra,
  };
}

export function fixture(
  replies: Record<string, Reply> = {},
  context: Partial<Context> = {},
) {
  const server = new ScriptedServer(replies);
  const recorded = recorder();
  const reports = {
    ...recorded,
    report: wrapTranscriptInvariants(recorded.report),
  };
  const logs: string[] = [];
  const held = heldWork(), { defer } = held;
  const adapter = new CodexAdapter({
    instanceID: "codex" as InstanceID,
    report: reports.report,
    log: ({ text }) => logs.push(text),
    ...context,
  }, { defer });
  const process = {
    pipe: (_input, { signal }) => server.pipe(signal),
  } as Pick<Process, "pipe"> as Process;
  return {
    ...reports,
    server,
    adapter,
    logs,
    held,
    /** Send native events in order and wait until the adapter handled them. */
    async native(...events: [string, ObjectValue][]) {
      for (const [method, params] of events) {
        await server.child.notify(method, { threadId: "th", ...params });
      }
      await server.child.ask("sync", "sync", {});
    },
    transcripts: () =>
      reports.observed.flatMap((event) =>
        event.kind === "transcript" ? [event.value] : []
      ),
    activities: () =>
      reports.observed.flatMap((event) =>
        event.kind === "sessions"
          ? [
            ...event.value.activity ?? [],
            ...(event.value.upsert ?? []).flatMap((fact) =>
              fact.activity ?? []
            ),
          ]
          : []
      ),
    start: () =>
      adapter.start({
        environment: { id: "place", epoch: 1, facets: { process } },
        settings: {},
      }, call),
  };
}
