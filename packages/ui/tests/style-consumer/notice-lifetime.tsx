// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onSettled } from "solid-js";
import {
  createDrafts,
  errorFeedback,
  type Feedback,
  type FeedbackOwner,
  operationFailure,
  type RevertStrip,
  type SessionRevert,
  type SessionRevertState,
} from "@otk/client";
import { DEFAULT_PREFS } from "@otk/protocol";
import SessionView from "../../components/SessionView.tsx";
import { registerTextPart } from "../../components/parts/TextPart.tsx";
import {
  type SessionPorts,
  SessionProvider,
} from "../../registries/session.tsx";
import { solidState } from "../../state/binding.ts";
import { bindSessionPresentation } from "../../state/session-presentation.ts";
import { useUiRegistries } from "../../registries/context.tsx";
import { useCommandPorts } from "../../keyboard/context.tsx";
import "./notice-lifetime.css" with { type: "text" };

export default function NoticeLifetime(props: { structured?: boolean } = {}) {
  const { commands, reportOperation } = useCommandPorts();
  registerTextPart(useUiRegistries().parts);
  let value: Feedback | undefined;
  const listeners = new Set<() => void>();
  const feedback: FeedbackOwner = {
    current: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    fail() {},
    clear() {},
  };
  const publishFeedback = (
    mode: "clear" | "pending" | "connection" | "error",
  ) => {
    value = mode === "error"
      ? errorFeedback(
        props.structured
          ? "The requested change was refused. Your input is kept. Review the target and try again when it is available. END OF REASON"
          : "Could not finish this action. Try again",
        {
          actionLabel: "Sending prompt",
          target: {
            sidecarId: "local",
            sessionID: "tstv1-notice",
            label: "Retained conversation",
          },
        },
      )
      : mode === "clear"
      ? undefined
      : {
        kind: mode,
        method: "session.prompt",
        text: mode === "pending"
          ? "Sending response"
          : mode === "connection"
          ? "Reconnecting. Your pending action is kept."
          : "Could not finish this action. Try again",
      };
    listeners.forEach((listener) => listener());
    if (mode === "error" && value?.failure) {
      reportOperation?.(operationFailure(value));
    }
  };
  styleTest.feedback = publishFeedback;
  styleTest.reconnectNotice = () => publishFeedback("connection");
  const drafts = createDrafts(solidState), write = drafts.writer("notice");
  const operation = solidState<SessionRevertState>({
    pending: "undo",
    phase: "staging",
    // Exercise the retained disclosure alongside 2.145's feedback. The
    // shared 2.114 fold only renders a control when there is a body to open.
    messages: [{
      id: "prompt",
      sessionID: "tstv1-notice",
      role: "user",
      time: { created: 1 },
      parts: [{
        id: "prompt-text",
        kind: "text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: "Captured prompt" }],
        }],
      }],
    }],
    record: {
      boundaryID: "prompt",
      messageIDs: ["prompt"],
      files: [],
      prompt: { input: "Captured prompt", mode: "normal", parts: [], time: 1 },
    },
  });
  styleTest.failRollback = () => {
    const error = errorFeedback(
      "The requested change was refused. Your input is kept. Review the target and try again when it is available. END OF REASON",
      {
        actionLabel: "Restoring prompts",
        target: { label: "Retained conversation" },
      },
    );
    operation.update((state) => {
      state.pending = undefined;
      state.phase = "failed";
      state.error = error;
      state.retryMutation = rollback.restore;
    });
    reportOperation?.(operationFailure(error));
  };
  const rollback: SessionRevert = {
    state: operation.state,
    matches: () => true,
    ready: () => undefined,
    confirm: () => Promise.resolve(),
    cancel() {},
    retry: () => Promise.resolve(),
    dismiss() {},
    revertTo: () => Promise.resolve(),
    restore: () => {
      setRestores(restores() + 1);
      return Promise.resolve();
    },
    undo: () => Promise.resolve(),
    redo: () => Promise.resolve(),
    hasPrompt: () => true,
    strip: () => undefined,
    dispose() {},
  };
  styleTest.resetNotice = () => {
    operation.update((state) => {
      state.pending = "undo";
      state.phase = "staging";
      state.retryMutation = undefined;
    });
    value = undefined;
    listeners.forEach((listener) => listener());
  };
  styleTest.settleNotice = () =>
    operation.update((state) => {
      state.pending = undefined;
      state.phase = "saved";
    });
  const [restores, setRestores] = createSignal(0);
  const [strip, setStrip] = createSignal<RevertStrip>({
    boundaryID: "prompt",
    messageIDs: ["prompt"],
    preview: "Captured prompt",
    files: [],
  });
  styleTest.refreshNotice = () => {
    setStrip({ ...strip(), messageIDs: [...strip().messageIDs] });
    operation.update((state) => {
      if (state.record) {
        state.record = {
          ...state.record,
          messageIDs: [...state.record.messageIDs],
        };
      }
    });
  };
  onSettled(() =>
    commands.register({
      id: "session.restore",
      title: "Restore",
      category: "Session",
      enabled: () => !operation.state.pending,
      run: () => {
        setRestores(restores() + 1);
      },
    })
  );
  const ports: SessionPorts = {
    supports: (capability) => capability === "restore",
    rpc: () => Promise.reject(new Error("No RPC expected")),
    sessionID: () => "tstv1-notice",
    directory: () => Promise.resolve("/project"),
    entry: () => undefined,
    permissions: () => [],
    questions: () => [],
    prefs: () => DEFAULT_PREFS,
    dirty() {},
    act: (action) => action(),
    send: () => Promise.resolve({ kind: "accepted", messageID: "msg_fixture" }),
    history: () => Promise.resolve([]),
    attachments: (parts) => Promise.resolve(parts),
    feedback,
  };
  const presentation = bindSessionPresentation({
    rollback,
    feedback,
    retry: () => Promise.resolve(),
    failures: () => ({
      target: { sidecarId: "local", sessionID: "tstv1-notice" },
      transcript: { messageIDs: [] },
    }),
  });
  return (
    <div class="notice-lifetime-scene" data-restores={restores()}>
      <SessionProvider ports={ports}>
        <SessionView
          sidecarId="local"
          info={{
            id: "tstv1-notice",
            directory: "/project",
            projectID: "project",
            title: "Notice lifetime",
            archived: false,
            time: { created: 1, updated: 1 },
          }}
          label="Notice lifetime"
          messages={[]}
          loading={false}
          paging={false}
          exhausted
          draft={drafts.get("notice")}
          connected
          prefs={DEFAULT_PREFS}
          permissions={[]}
          onOpenChild={() => {}}
          revert={null}
          busy={false}
          rollback={rollback}
          presentation={presentation}
          strip={strip()}
          onOlder={() => Promise.resolve()}
          onDraft={write}
          onPrompt={() => Promise.resolve()}
          activity={() => ({ running: false, unstarted: 0 })}
          onStop={() => Promise.resolve()}
        />
      </SessionProvider>
    </div>
  );
}
