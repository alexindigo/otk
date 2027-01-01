// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CoreHookName,
  HookCapabilityEntry,
  HookInvocation,
  SessionID,
} from "@otk/adapter";
import { parseJsonRecord } from "@otk/json";
import { id, type NativeEvent, number, type Row, text } from "./http.ts";
import { toolResult } from "./transcript.ts";

const observed = { mode: "observe", decisions: [], scope: "all" } as const;
const unsupported = { mode: "unsupported", decisions: [] } as const;

/**
 * What the HTTP API of a stock server gives. Changing prompts, tools or model
 * requests takes a plugin inside the server, which this adapter does not load.
 */
export const hookManifest: Readonly<
  Record<CoreHookName, HookCapabilityEntry>
> = {
  "session.start": observed,
  "session.end": observed,
  "prompt.before": unsupported,
  "tool.before": observed,
  "tool.after": observed,
  "approval.before": {
    mode: "intercept",
    decisions: ["allow", "deny", "ask"],
    scope: "permission-gated",
  },
  "subagent.start": observed,
  "subagent.stop": observed,
  "turn.stop": observed,
  "context.compact": observed,
  "model.before": unsupported,
};

/** Something the server reported that one of the observed hooks is about. */
export interface NativeHook {
  readonly hook: CoreHookName;
  readonly subject: Omit<HookInvocation, "hook" | "startToken" | "turnID">;
}

function jobStatus(status: unknown): "completed" | "failed" | "cancelled" {
  if (status === "completed" || status === "cancelled") return status;
  return "failed";
}

/**
 * Translates live server events into the observed hooks. It must see only the
 * event stream: histories and lists hold the same facts without being news.
 */
export class HookObserver {
  /** What is known of each open tool call, by session and call. */
  readonly #tools = new Map<string, Map<string, Row>>();
  readonly #jobs = new Map<string, string>();

  observe({ type, data }: NativeEvent): NativeHook | undefined {
    if (type === "experimental.job.updated") {
      return this.#subagent(parseJsonRecord(data.info));
    }
    const sessionID = text(data.sessionID) as SessionID | undefined;
    if (!sessionID) return;
    const about = (hook: CoreHookName, payload: Row): NativeHook => ({
      hook,
      subject: { sessionID, payload },
    });
    switch (type) {
      case "session.created":
        return about("session.start", {
          origin: "new",
          title: text(data.title),
          parentSessionID: text(data.parentID),
        });
      case "session.forked":
        return about("session.start", {
          origin: "fork",
          parentSessionID: text(data.parentID),
        });
      case "session.deleted":
      case "session.archived":
        return about("session.end", { reason: type.slice("session.".length) });
      case "session.compaction.started":
        return about("context.compact", {
          phase: "before",
          trigger: text(data.reason),
        });
      case "session.compaction.ended":
        return about("context.compact", {
          phase: "after",
          trigger: text(data.reason),
          summary: text(data.text),
        });
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        this.#tools.delete(sessionID);
        const outcome = type === "session.execution.succeeded"
          ? "completed"
          : type.slice("session.execution.".length);
        const { subject } = about("turn.stop", { outcome });
        // This adapter never continues a finished turn.
        return {
          hook: "turn.stop",
          subject: { ...subject, stopHookActive: false },
        };
      }
      case "session.tool.input.started":
        this.#calls(sessionID).set(id(data.id), {
          tool: text(data.name) ?? "tool",
        });
        return;
      case "session.tool.called": {
        const callID = id(data.id);
        const calls = this.#calls(sessionID);
        const call = {
          tool: "tool",
          ...calls.get(callID),
          callID,
          messageID: text(data.assistantMessageID),
          input: data.input,
        };
        calls.set(callID, call);
        return about("tool.before", call);
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const callID = id(data.id);
        const calls = this.#calls(sessionID);
        const call = calls.get(callID);
        calls.delete(callID);
        const { status, output, error } = toolResult(
          data,
          type === "session.tool.failed" ? "failed" : "completed",
        );
        return about("tool.after", {
          tool: "tool",
          callID,
          messageID: text(data.assistantMessageID),
          ...call,
          status,
          output,
          error: error ?? text(parseJsonRecord(data.error).message),
        });
      }
    }
  }

  #calls(sessionID: SessionID): Map<string, Row> {
    let calls = this.#tools.get(sessionID);
    if (!calls) this.#tools.set(sessionID, calls = new Map());
    return calls;
  }

  /** A job is also reported when it only moves to the background. */
  #subagent(info: Row): NativeHook | undefined {
    const agentID = text(info.id);
    const sessionID = text(info.sessionID) as SessionID | undefined;
    if (info.kind !== "subagent" || !agentID || !sessionID) return;
    const startedAt = number(parseJsonRecord(info.time).started);
    const running = info.status === "running";
    const state = `${startedAt} ${running}`;
    if (this.#jobs.get(agentID) === state) return;
    this.#jobs.set(agentID, state);
    const payload = {
      agentID,
      agentType: text(info.agent),
      childSessionID: text(info.childSessionID),
      startedAt,
    };
    return running
      ? { hook: "subagent.start", subject: { sessionID, payload } }
      : {
        hook: "subagent.stop",
        subject: {
          sessionID,
          // This adapter never continues a finished subagent.
          stopHookActive: false,
          payload: { ...payload, status: jobStatus(info.status) },
        },
      };
  }
}
