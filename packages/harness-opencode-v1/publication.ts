// SPDX-License-Identifier: LGPL-3.0-only
import type { ReportPort, SessionID, StreamID } from "@otk/contract";
import type { HarnessSink } from "@otk/harness";
import { permissionFact, projectFacts, questionFact } from "./report-facts.ts";

type ContentOp = Parameters<HarnessSink["content"]>[1];
type SessionMetadata = Parameters<
  typeof import("./report-facts.ts").sessionFact
>[0];

type Observations =
  & Pick<
    HarnessSink,
    | "heldContent"
    | "heldRepair"
    | "invalidate"
    | "retainedTerminalSessions"
    | "historyStarted"
  >
  & {
    content(id: string, event: ContentOp): void;
    session(entry: SessionMetadata): void;
    packet(entries: SessionMetadata[]): void;
  };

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
  return {
    ...(target.retainedTerminalSessions && {
      retainedTerminalSessions(candidates: readonly string[]) {
        return signal.aborted
          ? []
          : target.retainedTerminalSessions!(candidates);
      },
    }),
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
      project: Parameters<NonNullable<HarnessSink["projectMetadata"]>>[0],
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
    remove(id: string) {
      const active = stream();
      if (active) {
        report.sessions({ stream: active, remove: [id as SessionID] });
      }
    },
    content(id: string, event: ContentOp) {
      const active = stream();
      if (!active) return;
      const session = id as SessionID;
      switch (event.op) {
        case "permission.upsert":
          report.requests({
            stream: active,
            session,
            upsert: [permissionFact(event.request, true)],
          });
          break;
        case "question.upsert":
          report.requests({
            stream: active,
            session,
            upsert: [questionFact(event.request, true)],
          });
          break;
        case "permission.remove":
        case "question.remove":
          report.requests({
            stream: active,
            session,
            remove: [event.requestID],
            ...(event.op === "question.remove" ? { view: "question" } : {}),
          });
          break;
        default:
          target.content(id, event);
      }
    },
    heldRepair(
      id: string,
      repair: Parameters<NonNullable<HarnessSink["heldRepair"]>>[1],
    ) {
      if (!signal.aborted) target.heldRepair?.(id, repair);
    },
    historyStarted() {
      if (!signal.aborted) target.historyStarted?.();
    },
    heldContent(
      id: string,
      event: Parameters<NonNullable<HarnessSink["heldContent"]>>[1],
    ) {
      if (!signal.aborted) target.heldContent?.(id, event);
    },
    bootstrapComplete() {
      const active = stream();
      if (active) report.sessions({ stream: active, bootstrapped: true });
    },
    invalidate(value: Parameters<HarnessSink["invalidate"]>[0]) {
      if (!signal.aborted) target.invalidate(value);
    },
  };
}
