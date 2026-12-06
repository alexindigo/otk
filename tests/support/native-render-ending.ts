// SPDX-License-Identifier: LGPL-3.0-only
import { type Info, mapMessage, type RawPart } from "@otk/harness-opencode-v1";
import { partID as v2PartID } from "@otk/harness-opencode-v2-server";

export type RenderEnding = "complete" | "aborted" | "error" | "delete" | "idle";

export interface NativeRenderEvent {
  type: string;
  data?: {
    sessionID?: string;
    assistantMessageID?: string;
    ordinal?: number;
    delta?: string;
    error?: unknown;
    reason?: string;
  };
  properties?: {
    sessionID?: string;
    messageID?: string;
    partID?: string;
    field?: string;
    delta?: string;
    part?: Omit<Partial<RawPart>, "time"> & { time?: { end?: number } };
    info?: {
      id?: string;
      sessionID?: string;
      role?: string;
      time?: { completed?: number };
      error?: unknown;
    };
    status?: { type?: string };
    error?: { name?: string; data?: { message?: string } };
  };
}

function nativeSession(event: NativeRenderEvent): string | undefined {
  return event.data?.sessionID ?? event.properties?.sessionID ??
    event.properties?.part?.sessionID ?? event.properties?.info?.sessionID ??
    (event.type.startsWith("session.")
      ? event.properties?.info?.id
      : undefined);
}

function nativeRenderEnding(
  event: NativeRenderEvent,
): RenderEnding | undefined {
  switch (event.type) {
    case "session.deleted":
      return "delete";
    case "session.status":
      return event.properties?.status?.type === "idle" ? "idle" : undefined;
    case "session.execution.succeeded":
      // V2's adapter takes explicit successful execution as idle authority.
      return "idle";
    case "session.error":
      return event.properties?.error?.name === "MessageAbortedError"
        ? "aborted"
        : event.properties?.error
        ? "error"
        : undefined;
    case "session.execution.interrupted":
      return event.data?.reason === "user" ? "aborted" : undefined;
    case "session.execution.failed":
      return "error";
    case "session.step.ended":
      return "complete";
    case "message.updated": {
      const info = event.properties?.info;
      return info?.role === "assistant" && info.time?.completed !== undefined &&
          !info.error
        ? "complete"
        : undefined;
    }
  }
}

function nativePartEnded(event: NativeRenderEvent): boolean {
  return event.type === "session.text.ended" ||
    (event.type === "message.part.updated" &&
      event.properties?.part?.time?.end !== undefined);
}

function nativeRenderDelta(event: NativeRenderEvent) {
  if (event.type === "session.text.delta") {
    const { assistantMessageID: messageID, ordinal, delta } = event.data ?? {};
    if (!messageID || ordinal === undefined || delta === undefined) return;
    const partID = v2PartID(messageID, "text", ordinal);
    return {
      messageID,
      partID,
      delta,
    };
  }
  const { messageID, partID, delta, field } = event.properties ?? {};
  if (
    event.type === "message.part.delta" && field === "text" && messageID &&
    partID && delta !== undefined
  ) {
    return {
      messageID,
      partID,
      delta,
    };
  }
}

/** Ask the public V1 mapper for the opaque reference to a real native part. */
function v1RenderSourceRef(info: Info, part: RawPart) {
  const mapped = mapMessage(info, [part]).parts.find(({ id }) =>
    id === part.id
  );
  return mapped && "source" in mapped ? mapped.source?.ref : undefined;
}

/** An isolated test can observe the raw native input, then let exactly one
 * stock terminal fact through the adapter's ordinary event ingress. Suppressed
 * events are never replayed after idle or delete. */
export function nativeRenderEndingControl() {
  let sessionID: string | undefined;
  let target: RenderEnding | undefined;
  let terminal: { type: string; error?: unknown } | undefined;
  let earlyTerminal: string | undefined;
  const deltas: NonNullable<ReturnType<typeof nativeRenderDelta>>[] = [];
  const suppressed: string[] = [];
  const headers = new Map<string, Info>();
  const parts = new Map<string, RawPart>();

  function scope(id: string | undefined): void {
    if (sessionID || !id || !/^ses_[a-zA-Z0-9]+$/.test(id)) {
      throw new Error("Expected one native render session");
    }
    sessionID = id;
  }

  function arm(ending: string | undefined): void {
    if (!sessionID || !deltas.length || target) {
      throw new Error("Native render terminal requires an observed live delta");
    }
    if (earlyTerminal) {
      throw new Error(
        `Native reply had already started settling: ${earlyTerminal}`,
      );
    }
    switch (ending) {
      case "complete":
      case "aborted":
      case "error":
      case "idle":
      case "delete":
        target = ending;
        return;
      default:
        throw new Error("Unknown native render terminal");
    }
  }

  function drop(event: NativeRenderEvent): boolean {
    if (!sessionID || nativeSession(event) !== sessionID) return false;
    if (!target) {
      const info = event.properties?.info;
      const part = event.properties?.part;
      if (event.type === "message.updated" && info?.id && info.time) {
        headers.set(info.id, info as Info);
      }
      if (
        event.type === "message.part.updated" && part?.id &&
        part.type === "text"
      ) {
        parts.set(part.id, part as RawPart);
      }
      const delta = nativeRenderDelta(event);
      if (delta) deltas.push(delta);
      if (
        deltas.length && (nativeRenderEnding(event) || nativePartEnded(event))
      ) {
        earlyTerminal = event.type;
      }
      return false;
    }
    if (!terminal && nativeRenderEnding(event) === target) {
      terminal = {
        type: event.type,
        error: event.data?.error ?? event.properties?.error,
      };
      return false;
    }
    suppressed.push(event.type);
    return true;
  }

  function release(): void {
    sessionID = undefined;
    target = undefined;
    terminal = undefined;
    earlyTerminal = undefined;
    deltas.length = 0;
    suppressed.length = 0;
    headers.clear();
    parts.clear();
  }

  return {
    scope,
    arm,
    drop,
    release,
    observe: () => ({
      sessionID,
      target,
      deltas: deltas.map((delta) => {
        const info = headers.get(delta.messageID);
        const part = parts.get(delta.partID);
        return info && part
          ? { ...delta, sourceRef: v1RenderSourceRef(info, part) }
          : delta;
      }),
      earlyTerminal,
      terminal,
      suppressed,
    }),
  };
}
