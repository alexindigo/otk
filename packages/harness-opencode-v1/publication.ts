// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  ReportPort,
  SessionID,
  StreamID,
  TranscriptReport,
} from "@otk/contract";
import type { HarnessSink } from "@otk/harness";
import { permissionFact, projectFacts, questionFact } from "./report-facts.ts";
import { historyEntryFact } from "./history-mapping.ts";
import {
  transcriptMessageFact,
  transcriptPartFact,
} from "./transcript-facts.ts";
import type { RawPart } from "./types.ts";

type ContentOp = Parameters<HarnessSink["content"]>[1];
type SessionMetadata = Parameters<
  typeof import("./report-facts.ts").sessionFact
>[0];

type TranscriptChange = Omit<TranscriptReport, "stream" | "session">;

/** Translate legacy native mappings while page reads still consume them. */
export function transcriptChange(
  event: ContentOp,
  native?: readonly RawPart[],
): TranscriptChange | undefined {
  switch (event.op) {
    case "message.upsert":
      return {
        upsert: { messages: [transcriptMessageFact(event.message, native)] },
      };
    case "message.remove":
      return { remove: { messages: [event.messageID] } };
    case "part.upsert": {
      const raw = native?.[0];
      const part = transcriptPartFact(event.part, raw);
      const message = event.messageID;
      return {
        upsert: { parts: [{ message, part }] },
        ...((part.kind === "text" || part.kind === "reasoning") && raw &&
            raw.time?.start === undefined && raw.text !== undefined
          ? {
            final: [{
              key: { message, part: part.id },
              text: raw.text,
              kind: part.kind,
            }],
          }
          : {}),
      };
    }
    case "part.remove":
      return {
        remove: { parts: [{ message: event.messageID, part: event.partID }] },
      };
    case "session.selection":
      return { state: { selection: event.selection } };
    case "session.revert":
      return {
        state: event.boundaryID
          ? {
            revert: {
              boundaryID: event.boundaryID,
              messageIDs: event.messageIDs,
              files: event.files,
              prompt: event.prompt && historyEntryFact(event.prompt),
            },
          }
          : { cleared: ["revert"] },
      };
    case "session.revert.committed":
      return {
        state: {
          revertCommitted: { boundaryID: event.boundaryID, at: event.at },
        },
      };
    case "todo.set":
      return { state: { todos: event.items } };
    case "diff.set":
      return { state: { diff: event.files } };
  }
}

type Observations =
  & Pick<
    HarnessSink,
    "invalidate" | "retainedTerminalSessions" | "historyStarted"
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
    ...(target.retainedTerminalSessions && {
      retainedTerminalSessions(candidates: readonly string[]) {
        return signal.aborted
          ? []
          : target.retainedTerminalSessions!(candidates);
      },
    }),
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
    content(id: string, event: ContentOp, native?: readonly RawPart[]) {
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
        default: {
          const change = transcriptChange(event, native);
          if (change) transcript(id, change);
          else target.content(id, event);
        }
      }
    },
    heldRepair(
      id: string,
      repair: Parameters<NonNullable<HarnessSink["heldRepair"]>>[1],
    ) {
      if (repair.kind === "compaction") {
        transcript(id, { invalid: { kind: "compaction" } });
      } else if (repair.kind === "revert") {
        transcript(id, { invalid: { kind: "tail", from: repair.boundaryID } });
      } else {
        transcript(id, { invalid: { kind: "edit", from: repair.messageID } });
      }
    },
    historyStarted() {
      if (!signal.aborted) target.historyStarted?.();
    },
    heldContent(
      id: string,
      event: Parameters<NonNullable<HarnessSink["heldContent"]>>[1],
    ) {
      const change = transcriptChange(event);
      if (change) transcript(id, change);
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
