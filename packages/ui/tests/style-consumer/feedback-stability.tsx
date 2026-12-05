// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, Show } from "solid-js";
import { createDrafts, createSessionRename, RequestFailure } from "@otk/client";
import { DEFAULT_PREFS } from "@otk/protocol";
import {
  type SessionPorts,
  SessionProvider,
} from "../../registries/session.tsx";
import Form, { FormInput } from "../../components/Form.tsx";
import Dialog from "../../components/surface/Dialog.tsx";
import SidebarRow, {
  SidebarFeedback,
  SidebarFrame,
} from "../../components/SidebarRow.tsx";
import { TreeNode } from "../../components/Tree.tsx";
import TitleEditor, { TitleFeedback } from "../../components/TitleEditor.tsx";
import Prompt from "../../components/Prompt.tsx";
import AuthColumn from "../../components/AuthColumn.tsx";
import { solidState } from "../../state/binding.ts";
import { useCommandPorts } from "../../keyboard/context.tsx";
import NoticeLifetime from "./notice-lifetime.tsx";
import "./feedback-stability.css" with { type: "text" };
import "../../shell/Shell.css" with { type: "text" };

const reason =
  "The requested change was refused. Your input is kept. Review the target and try again when it is available. END OF REASON";
function failure(field?: string) {
  return new RequestFailure({
    code: "fixture.feedback-rejected",
    retry: "new-intent",
    diagnosticID: "feedback-stability",
    ...(field ? { field } : {}),
    facts: {
      actionLabel: "Saving task",
      target: { label: "Retained task" },
      reason,
    },
  });
}

type ModalPort = { onModal?(element?: HTMLDialogElement): void };

function FormScene(props: ModalPort & { auth?: boolean }) {
  const [open, setOpen] = createSignal(true);
  let settled: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  styleTest.fieldFailure = (name) =>
    settled?.reject(failure(name || undefined));
  const form = () => (
    <Form
      title="Task"
      submitLabel="Save task"
      onSubmit={() => {
        settled = Promise.withResolvers<void>();
        return settled.promise;
      }}
    >
      <label>
        Name<FormInput name="taskName" required />
      </label>
      <label>
        Description<FormInput name="description" />
      </label>
    </Form>
  );
  if (props.auth) {
    return (
      <section class="feedback-stability-bottom">
        <div class="otk-auth-view">
          <AuthColumn title="Sign in">{form()}</AuthColumn>
        </div>
      </section>
    );
  }
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>New task</button>
      <Show when={open()}>
        <Dialog
          occurrence={props}
          id="feedback-stability"
          title="New task"
          size="form"
          onClose={() => setOpen(false)}
          onModal={styleTest.modal}
        >
          {form()}
        </Dialog>
      </Show>
    </>
  );
}

function InlineScene() {
  let settled: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const { reportOperation } = useCommandPorts();
  const owner = createSessionRename({
    factory: solidState,
    reportOperation,
    rename() {
      settled = Promise.withResolvers<void>();
      return settled.promise;
    },
  });
  owner.start({
    sidecarId: "local",
    sessionID: "tstv1-stability",
    title: "Original task",
  }, "row");
  styleTest.fieldFailure = () => settled?.reject(failure());
  return (
    <section aria-label="Session name" class="feedback-stability-inline">
      <h2>Rename session</h2>
      <TreeNode
        path={[]}
        class="otk-sidebar-tree"
        selected
        node={() => null}
        frame={({ class: surface, children }) => (
          <SidebarFrame
            frame={{ selected: true, class: `${surface} otk-session-row` }}
          >
            {children}
          </SidebarFrame>
        )}
        feedback={() => (
          <SidebarFeedback>
            <TitleFeedback owner={owner} id="rename-feedback" />
          </SidebarFeedback>
        )}
        header={() => (
          <SidebarRow
            editing={owner.editing}
            control={<button type="button">Session actions</button>}
            title={{ text: "Original task", pending: owner.state.pendingTitle }}
            editor={owner.editing
              ? (
                <TitleEditor
                  owner={owner}
                  feedbackID="rename-feedback"
                  label="Rename session"
                />
              )
              : undefined}
          />
        )}
      />
    </section>
  );
}

function StandaloneScene() {
  const drafts = createDrafts(solidState), write = drafts.writer("standalone");
  let settled: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  styleTest.fieldFailure = () => settled?.reject(failure());
  const ports: SessionPorts = {
    supports: () => true,
    rpc: () => Promise.reject(new Error("No RPC expected")),
    sessionID: () => "tstv1-standalone",
    directory: () => Promise.resolve("/project"),
    entry: () => undefined,
    permissions: () => [],
    questions: () => [],
    prefs: () => DEFAULT_PREFS,
    dirty() {},
    act: (action) => action(),
    submit: async (action) => {
      await action(undefined, () => {}, "msg_fixture");
      return { kind: "committed", messageID: "msg_fixture" };
    },
    history: () => Promise.resolve([]),
    attachments: (parts) => Promise.resolve(parts),
  };
  return (
    <section class="feedback-stability-bottom" aria-label="Standalone composer">
      <div class="feedback-stability-transcript">
        <h2>Task conversation</h2>
      </div>
      <SessionProvider ports={ports}>
        <Prompt
          value={drafts.get("standalone")}
          connected
          onChange={write}
          onSubmit={() => {
            settled = Promise.withResolvers<void>();
            return settled.promise;
          }}
          activity={() => ({ running: true, unstarted: 0 })}
          onStop={() =>
            Promise.resolve()}
        />
      </SessionProvider>
    </section>
  );
}

export default function FeedbackStability(props: ModalPort) {
  const surface = new URL(location.href).searchParams.get("surface");
  return surface === "dialog"
    ? <FormScene onModal={props.onModal} />
    : surface === "auth"
    ? <FormScene auth />
    : surface === "inline"
    ? <InlineScene />
    : surface === "standalone"
    ? <StandaloneScene />
    : <NoticeLifetime structured />;
}
