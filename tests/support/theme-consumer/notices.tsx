// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import {
  createDrafts,
  errorFeedback,
  type Feedback,
  type FeedbackOwner,
  operationFailure,
  type SessionRevert,
  type SessionRevertState,
} from "@otk/client";
import type { Message, Preferences } from "@otk/protocol";
import {
  bindSessionPresentation,
  CommandProvider,
  type SessionPorts,
  SessionProvider,
  SessionView,
  solidState,
} from "@otk/ui";
import { consumerNotices } from "../../reuse/ui-consumer/notices.tsx";

/** Independent public SessionView inputs, not an invented native revert failure. */
export default function Notices(props: { prefs: Preferences }) {
  const drafts = createDrafts(solidState),
    write = drafts.writer("theme-notice");
  const retained: Message[] = [{
    id: "prompt",
    sessionID: "tstv1-theme-notice",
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
  }];
  const record = {
    boundaryID: "prompt",
    messageIDs: ["prompt"],
    files: [],
    prompt: {
      input: "Captured prompt",
      mode: "normal" as const,
      parts: [],
      time: 1,
    },
  };
  const operation = solidState<SessionRevertState>({
    phase: "saved",
    record,
    messages: retained,
  });
  let current: Feedback | undefined;
  const listeners = new Set<() => void>();
  const feedback: FeedbackOwner = {
    current: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    fail() {},
    clear() {},
  };
  const notices = consumerNotices();
  const rollback: SessionRevert = {
    state: operation.state,
    matches: () => true,
    ready: () => undefined,
    confirm: () => Promise.resolve(),
    cancel() {},
    retry: () => Promise.resolve(),
    dismiss() {},
    revertTo: () => Promise.resolve(),
    restore: () => Promise.resolve(),
    undo: () => Promise.resolve(),
    redo: () => Promise.resolve(),
    hasPrompt: () => true,
    strip: () => undefined,
    dispose() {},
  };
  const ports: SessionPorts = {
    supports: () => false,
    rpc: () =>
      Promise.reject(new Error("No native RPC in public notice scene")),
    sessionID: () => "tstv1-theme-notice",
    directory: () => Promise.resolve("/project"),
    entry: () => undefined,
    permissions: () => [],
    questions: () => [],
    prefs: () => props.prefs,
    dirty() {},
    act: (action) => action(),
    submit: async (action) => {
      await action(undefined, () => {}, "msg_fixture");
      return { kind: "committed", messageID: "msg_fixture" };
    },
    history: () => Promise.resolve([]),
    attachments: (parts) => Promise.resolve(parts),
    feedback,
  };
  const select = (value: string) => {
    const failure = value === "error" || value === "notice-error"
      ? errorFeedback("The requested rollback is no longer available", {
        actionLabel: "Rolling back conversation",
        // This standalone consumer does not offer session navigation.
        target: { label: "Public composer notice" },
      })
      : undefined;
    operation.update((state) => {
      state.pending = value === "pending" ? "revert" : undefined;
      state.record = ["strip", "pending", "error"].includes(value)
        ? record
        : undefined;
      // The disclosure owns retained transcript content, not the draft label.
      state.messages = state.record ? retained : undefined;
      state.phase = value === "pending"
        ? "staging"
        : value === "error"
        ? "failed"
        : "saved";
      state.error = state.phase === "failed" ? failure : undefined;
    });
    // D87: response settlement publishes on the operation channel, never
    // by asking a renderer to reinterpret rollback state as an alert.
    if (failure) notices.report(operationFailure(failure));
    current = value === "notice-pending"
      ? { kind: "pending", text: "Saving response" }
      : value === "notice"
      ? { kind: "info", text: "Captured browser-local feedback" }
      : undefined;
    for (const listener of listeners) listener();
  };
  const presentation = bindSessionPresentation({
    rollback,
    feedback: ports.feedback,
    retry: () => Promise.resolve(),
    failures: () => ({
      target: { sidecarId: "local", sessionID: "tstv1-theme-notice" },
      transcript: { messageIDs: [] },
    }),
  });
  return (
    <CommandProvider
      commands={notices.commands}
      reportOperation={notices.report}
    >
      <nav aria-label="Public notice state">
        <For
          each={[
            "strip",
            "pending",
            "error",
            "notice",
            "notice-pending",
            "notice-error",
          ]}
        >
          {(value) => (
            <button
              type="button"
              data-theme-notice={value}
              onClick={() => select(value)}
            >
              {value}
            </button>
          )}
        </For>
      </nav>
      <div class="theme-notice-session">
        <SessionProvider ports={ports}>
          <SessionView
            sidecarId="local"
            info={{
              id: "tstv1-theme-notice",
              directory: "/project",
              projectID: "project",
              title: "Public composer notice",
              archived: false,
              time: { created: 1, updated: 1 },
            }}
            label="Public composer notice"
            messages={[]}
            loading={false}
            paging={false}
            exhausted
            connected
            prefs={props.prefs}
            permissions={[]}
            onOpenChild={() => {}}
            child={false}
            revert={null}
            busy={false}
            draft={drafts.get("theme-notice")}
            onDraft={write}
            onPrompt={() => Promise.resolve()}
            activity={() => ({ running: false, unstarted: 0 })}
            onStop={() => Promise.resolve()}
            onOlder={() => Promise.resolve()}
            presentation={presentation}
            rollback={rollback}
          />
        </SessionProvider>
      </div>
      <notices.Host />
    </CommandProvider>
  );
}
