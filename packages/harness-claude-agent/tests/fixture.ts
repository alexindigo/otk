// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  Context,
  EnvironmentView,
  Process,
  ReportPort,
} from "@otk/contract";

export type Report = {
  [Name in keyof ReportPort]-?: [
    Name,
    Parameters<NonNullable<ReportPort[Name]>>[0],
  ];
}[keyof ReportPort];

export const call = (signal = new AbortController().signal): Call => ({
  signal,
});

/** A context that records every report in order. */
export function recordingContext() {
  const reports: Report[] = [];
  let streams = 0;
  const note = <Name extends keyof ReportPort>(name: Name) =>
  (
    input: Parameters<NonNullable<ReportPort[Name]>>[0],
  ) => {
    reports.push([name, structuredClone(input)] as Report);
  };
  const report: ReportPort = {
    open(input) {
      note("open")(input);
      return { stream: `stream-${++streams}` };
    },
    close: note("close"),
    status: note("status"),
    sessions: note("sessions"),
    transcript: note("transcript"),
    requests: note("requests"),
    projects: note("projects"),
  };
  const stored = new Map<string, unknown>();
  const context: Context = {
    instanceID: "instance" as Context["instanceID"],
    report,
    log() {},
    storage: {
      get: ({ key }) => Promise.resolve({ value: stored.get(key) }),
      put({ key, value }) {
        stored.set(key, structuredClone(value));
        return Promise.resolve({});
      },
      delete({ key }) {
        stored.delete(key);
        return Promise.resolve({});
      },
      scan: ({ prefix = "" }) =>
        Promise.resolve({
          items: [...stored].filter(([key]) => key.startsWith(prefix)).map((
            [key, value],
          ) => ({ key, value })),
        }),
      batch: () => Promise.reject(new Error("Unused")),
    },
  };
  return {
    context,
    reports,
    stored,
    of: <Name extends keyof ReportPort>(name: Name) =>
      reports.flatMap(([kind, input]) =>
        kind === name ? [input] : []
      ) as Parameters<NonNullable<ReportPort[Name]>>[0][],
  };
}

export function environment(process: Process): EnvironmentView {
  return { id: "place", epoch: 1, facets: { process } };
}
