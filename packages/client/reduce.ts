// SPDX-License-Identifier: LGPL-3.0-only
import {
  compareMessages,
  mergePromptSelection,
  reduceMessage,
  sessionErrorMessage,
  type SessionErrorState,
} from "@otk/protocol";
import type {
  ContentOp,
  FileDiff,
  Message,
  PermissionRequest,
  QuestionRequest,
  RevertCommit,
  RevertInfo,
  Todo,
} from "@otk/protocol";
export interface ContentState {
  selection?: import("@otk/protocol").PromptSelection;
  messages: Message[];
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  forms?: import("@otk/protocol").FormRequest[];
  todos: Todo[];
  diffs: FileDiff[];
  revert: RevertInfo | null;
  revertCommitted?: RevertCommit;
  error?: string;
  errorState?: SessionErrorState;
  recovering?: {
    messageID: string;
    partID: string;
    generation: number;
    state?: "recovering" | "unavailable";
  }[];
}
export function emptyContent(): ContentState {
  return {
    messages: [],
    permissions: [],
    questions: [],
    todos: [],
    diffs: [],
    revert: null,
  };
}
/** Copy non-body state without evaluating a canonical owner's lazy message getter. */
export function contentMetadata(
  state: ContentState,
): Omit<ContentState, "messages"> {
  const { messages: _messages, ...metadata } = Object.getOwnPropertyDescriptors(
    state,
  );
  return Object.defineProperties({}, metadata) as Omit<
    ContentState,
    "messages"
  >;
}
export function reduceRecovery<T extends Omit<ContentState, "messages">>(
  state: T,
  op: ContentOp,
  sourceAccepted = false,
): T {
  if (op.op === "stream.reconcile") return state;
  if (op.op === "stream.recovery") {
    const previous = state.recovering?.find((p) =>
      p.messageID === op.messageID && p.partID === op.partID
    );
    if (previous && previous.generation > op.generation) return state;
    const recovering = (state.recovering ?? []).filter((p) =>
      p.messageID !== op.messageID || p.partID !== op.partID
    );
    if (op.state !== "ready") {
      recovering.push({
        messageID: op.messageID,
        partID: op.partID,
        generation: op.generation,
        state: op.state,
      });
    }
    return { ...state, recovering };
  }
  if (state.recovering?.length) {
    const recovering = state.recovering.filter((p) => {
      if (op.op === "message.remove") return p.messageID !== op.messageID;
      if (op.op === "part.remove") {
        return p.messageID !== op.messageID || p.partID !== op.partID;
      }
      if (
        op.op !== "part.upsert" || !sourceAccepted ||
        p.messageID !== op.messageID ||
        p.partID !== op.part.id
      ) return true;
      return (op.part.kind === "text" || op.part.kind === "reasoning") &&
        (op.part.stream?.mode === "replace" || op.part.stream?.recovering);
    });
    if (recovering.length !== state.recovering.length) {
      return { ...state, recovering };
    }
  }
  return state;
}
export function reduce(state: ContentState, op: ContentOp): ContentState {
  state = reduceRecovery(state, op);
  if (op.op === "stream.reconcile" || op.op === "stream.recovery") return state;
  if (op.op === "session.selection") {
    return {
      ...state,
      selection: mergePromptSelection(state.selection ?? {}, op.selection),
    };
  }
  if (op.op === "agent.colors") {
    return {
      ...state,
      messages: state.messages.map((message) =>
        message.role === "context" ? message : ({
          ...message,
          agentColor: message.agent === undefined
            ? undefined
            : op.colors[message.agent],
        })
      ),
    };
  }
  if (op.op === "session.error") {
    if (op.errorState) {
      if (op.errorState.revision <= (state.errorState?.revision ?? -1)) {
        return state;
      }
      return {
        ...state,
        errorState: op.errorState,
        error: sessionErrorMessage(op.errorState),
      };
    }
    return state.errorState ? state : { ...state, error: op.error };
  }
  if (op.op === "form.upsert") {
    return {
      ...state,
      forms: [
        ...(state.forms ?? []).filter((f) => f.id !== op.request.id),
        op.request,
      ],
    };
  }
  if (op.op === "form.remove") {
    return {
      ...state,
      forms: (state.forms ?? []).filter((f) => f.id !== op.requestID),
    };
  }
  if (op.op === "question.upsert") {
    return {
      ...state,
      questions: [
        ...state.questions.filter((q) => q.id !== op.request.id),
        op.request,
      ].sort((a, b) => a.id.localeCompare(b.id)),
    };
  }
  if (op.op === "question.remove") {
    return {
      ...state,
      questions: state.questions.filter((q) => q.id !== op.requestID),
    };
  }
  if (op.op === "session.revert") {
    return {
      ...state,
      revert: op.boundaryID
        ? {
          boundaryID: op.boundaryID,
          messageIDs: op.messageIDs,
          files: op.files,
          ...(op.prompt === undefined ? {} : { prompt: op.prompt }),
        }
        : null,
    };
  }
  if (op.op === "session.revert.committed") {
    const { boundaryID, at } = op;
    return { ...state, revertCommitted: { boundaryID, at } };
  }
  if (op.op === "permission.upsert") {
    const permissions = [...state.permissions];
    const at = permissions.findIndex((request) => request.id === op.request.id);
    if (at < 0) permissions.push(op.request);
    else permissions[at] = op.request;
    return {
      ...state,
      permissions: permissions.sort((a, b) => a.time - b.time),
    };
  }
  if (op.op === "permission.remove") {
    return {
      ...state,
      permissions: state.permissions.filter((p) => p.id !== op.requestID),
    };
  }
  if (op.op === "todo.set") return { ...state, todos: op.items };
  if (op.op === "diff.set") return { ...state, diffs: op.files };
  if (op.op === "message.remove") {
    return {
      ...state,
      recovering: state.recovering?.filter((p) => p.messageID !== op.messageID),
      messages: state.messages.filter((m) => m.id !== op.messageID),
    };
  }
  if (op.op === "message.upsert") {
    const message = reduceMessage(
      state.messages.find((m) => m.id === op.message.id),
      op,
    )!;
    return {
      ...state,
      messages: [...state.messages.filter((m) => m.id !== message.id), message]
        .sort((a, b) => compareMessages(a, b)),
    };
  }
  const messages = state.messages.map((message) =>
    message.id === op.messageID ? reduceMessage(message, op)! : message
  );
  return {
    ...reduceRecovery(
      state,
      op,
      messages.some((message, index) => message !== state.messages[index]),
    ),
    messages,
  };
}
