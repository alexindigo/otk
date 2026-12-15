// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  ReportPort,
  RequestsReport,
  SessionID,
  StreamID,
  TranscriptReport,
} from "@otk/contract";
import { projectFacts, sessionFact } from "./report-facts.ts";
import type { nativeProjectMetadata } from "./project-presentation.ts";

type SessionMetadata = Parameters<
  typeof import("./report-facts.ts").sessionFact
>[0];

type TranscriptChange = Omit<TranscriptReport, "stream" | "session">;

interface Observations {
  session(entry: SessionMetadata): void;
  packet(entries: SessionMetadata[]): void;
}

/** Async work captures this connection's port, never a replacement's sink. */
export function connectionPublication(
  target: Observations,
  report: ReportPort,
  activeStream: () => StreamID | undefined,
  signal: AbortSignal,
) {
  function stream(): StreamID | undefined {
    if (!signal.aborted) return activeStream();
  }
  function transcript(id: string, change: TranscriptChange): void {
    const active = stream();
    if (active) {
      report.transcript({
        stream: active,
        session: id as SessionID,
        ...change,
      });
    }
  }
  return {
    transcript,
    activity(id: string, fact: Omit<ActivityFact, "session">) {
      const active = stream();
      if (active) {
        report.sessions({
          stream: active,
          activity: [{ session: id as SessionID, ...fact }],
        });
      }
    },
    error(value: { code: string; message: string }) {
      if (!signal.aborted) {
        report.status({
          problem: {
            code: value.code,
            outcome: "unknown",
            text: value.message,
          },
        });
      }
    },
    projectSeeds(
      values: Parameters<typeof projectFacts>[0],
      directory?: string,
    ) {
      const active = stream();
      if (!active) return;
      const { projects, directories } = projectFacts(values);
      const authoritative = directories.every(function known(item) {
        return !item.populationUnknown;
      });
      report.projects({
        stream: active,
        upsert: projects,
        directories: {
          items: directories,
          complete: { authority: authoritative ? "current" : "unknown" },
        },
        ...(directory ? { directoryScope: [directory] } : {}),
      });
    },
    projectMetadata(
      project: NonNullable<ReturnType<typeof nativeProjectMetadata>>,
      origin: "event" | "edit",
    ) {
      const active = stream();
      if (!active) return;
      report.projects({
        stream: active,
        origin,
        upsert: [{
          ...project.presentation,
          updated: project.updated,
          topology: project.topology,
        }],
      });
    },
    projectAuthority(authority: "current" | "unknown") {
      const active = stream();
      if (active) report.projects({ stream: active, authority });
    },
    connection(state: "connected" | "reconnecting") {
      if (!signal.aborted) report.status({ state });
    },
    session(entry: SessionMetadata) {
      if (stream()) target.session(entry);
    },
    packet(entries: SessionMetadata[]) {
      if (stream()) target.packet(entries);
    },
    remove(id: string, metadata?: SessionMetadata) {
      const active = stream();
      if (active) {
        report.sessions({
          stream: active,
          ...(metadata && { upsert: [sessionFact(metadata)] }),
          remove: [id as SessionID],
        });
      }
    },
    requests(id: string, change: Omit<RequestsReport, "stream" | "session">) {
      const active = stream();
      if (active) {
        report.requests({
          stream: active,
          session: id as SessionID,
          ...change,
        });
      }
    },
    bootstrapComplete() {
      const active = stream();
      if (active) report.sessions({ stream: active, bootstrapped: true });
    },
  };
}
