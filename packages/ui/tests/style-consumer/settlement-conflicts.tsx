// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../../tests/fixtures/permission-options.ts";
import { randomID } from "@otk/protocol";
import { createSignal, onCleanup, Show } from "solid-js";
import {
  CommandHub,
  NotificationHub,
  operationFailure,
  operationFailureNote,
  RequestTracker,
  Rpc,
} from "@otk/client";
import {
  DEFAULT_PREFS,
  type PermissionRequest,
  type QuestionRequest,
} from "@otk/protocol";
import {
  type SessionPorts,
  SessionProvider,
} from "../../registries/session.tsx";
import { bindFeedback } from "../../state/feedback.ts";
import ComposerNotice from "../../components/ComposerNotice.tsx";
import OperationFeedback from "../../components/OperationFeedback.tsx";
import PermissionDock from "../../components/PermissionDock.tsx";
import QuestionDock from "../../components/QuestionDock.tsx";
import FormDock from "../../components/FormDock.tsx";
import {
  bindFormDock,
  bindPermissionDock,
  bindQuestionDock,
} from "../../features/request-dock-bindings.ts";
import type { FormRequest } from "@otk/protocol";
import Toasts from "../../components/Toasts.tsx";
import { useDisclosures } from "../../components/Disclosure.tsx";
import { registerToastChannel } from "../../features/notify/toast.ts";
import { useOperationReporter } from "../../keyboard/context.tsx";

/** Controlled remount consumer: real client admission/feedback and shipped docks. */
export default function SettlementConflicts() {
  const report = useOperationReporter();
  const kind = new URL(location.href).searchParams.get("kind") ?? "permission";
  const sessionID = "tstv1-settlement-fixture";
  const requestID = "already-admitted-request";
  const [sent, setSent] = createSignal(0);
  const tracker = new RequestTracker({
    send: (frame) => {
      if (frame.t === "request") setSent((value) => value + 1);
    },
    sidecarId: "remote",
    sessionTitle: () => "Reply target",
  });
  tracker.connect(
    { id: randomID(), expiresAt: Date.now() + 60000 },
    4,
  );
  const rpc = new Rpc(() => {}, tracker);
  const feedback = rpc.feedback(sessionID);
  const current = bindFeedback(() => feedback);
  const commands = new CommandHub();
  const hub = new NotificationHub(
    () => ({ channels: ["toast"] }),
    (command, args) => commands.run(command, args),
    () => {},
  );
  const toast = registerToastChannel(hub, useDisclosures());
  onCleanup(toast.stop);
  const replyFailure = (cause: unknown) => {
    const note = operationFailureNote(operationFailure(cause, {
      facts: {
        target: { sidecarId: "remote", sessionID, label: "Reply target" },
      },
    }));
    if (note) hub.publish(note);
  };
  const options = { owner: sessionID };
  if (kind === "permission") {
    rpc.start(
      "permission.reply",
      { requestID, sessionID, optionId: "once" },
      options,
    );
  } else if (kind === "question") {
    rpc.start("question.reply", { requestID, answers: [["A"]] }, options);
  } else {
    rpc.start("form.reply", { requestID, answer: { choice: "A" } }, options);
  }
  onCleanup(() => tracker.stop());
  const ports: SessionPorts = {
    supports: () => true,
    connected: () => true,
    rpc: (method, params, input) => rpc.call(method, params, input),
    feedback,
    sessionID: () => sessionID,
    failureTarget: () => ({
      sidecarId: "remote",
      sessionID,
      label: "Reply target",
    }),
    directory: () => Promise.resolve("/fixture"),
    entry: () => undefined,
    permissions: () => [],
    questions: () => [],
    questionResponse: (id) => rpc.questionResponse(id),
    observeQuestionResponse: (listener) => tracker.subscribe(listener),
    prefs: () => DEFAULT_PREFS,
    dirty() {},
    act: (action) => action(),
    send: () => Promise.resolve({ kind: "accepted", messageID: "msg_fixture" }),
    history: () => Promise.resolve([]),
    attachments: (parts) => Promise.resolve(parts),
  };
  const notice = () => (
    <ComposerNotice>
      <Show when={current()?.kind === "pending" ? current() : undefined}>
        {(value) => <OperationFeedback feedback={value()} />}
      </Show>
    </ComposerNotice>
  );
  const permission: PermissionRequest = {
    id: requestID,
    sessionID,
    kind: "bash",
    title: "Permission response fixture",
    patterns: ["printf fixture"],
    alwaysPatterns: ["printf *"],
    options: standardPermissionOptions,
    detail: { kind: "bash", command: "printf fixture", cwd: "/fixture" },
    time: 1794542400000,
  };
  const question: QuestionRequest = {
    id: requestID,
    sessionID,
    questions: [{
      header: "Choice",
      text: "Choose a response",
      options: [{ label: "A" }, { label: "B" }],
      multiple: false,
      custom: false,
    }],
  };
  const form: FormRequest = {
    id: requestID,
    owner: { kind: "session", sessionID },
    directory: "/fixture",
    title: "Form response fixture",
    fields: [{ key: "choice", type: "string", title: "Choice", default: "A" }],
  };
  return (
    <section data-settlement-frames={sent()}>
      <h2>Another {kind} response was already sent</h2>
      <p>
        {kind === "question"
          ? "A fresh dock shows the response already in flight."
          : "A fresh view attempts a different response; the first reply remains pending."}
      </p>
      <SessionProvider ports={ports}>
        {kind === "permission"
          ? (
            <PermissionDock
              {...bindPermissionDock(permission, ports, report)}
              request={permission}
              notice={notice}
              onDirty={() => {}}
              onReply={(input) =>
                rpc.call("permission.reply", input, options).then(
                  () => {},
                  replyFailure,
                )}
            />
          )
          : kind === "question"
          ? (
            <QuestionDock
              {...bindQuestionDock(() => question, ports)}
              request={question}
              notice={notice}
              onDirty={() => {}}
              onReply={(id, answers) =>
                answers
                  ? rpc.call(
                    "question.reply",
                    { requestID: id, answers },
                    options,
                  ).then(() => {})
                  : rpc.call("question.reject", { requestID: id }, options)
                    .then(() => {})}
            />
          )
          : (
            <FormDock
              {...bindFormDock(() => form)}
              request={form}
              failureTarget={ports.failureTarget!()}
              connected
              onReply={(answer) =>
                rpc.call("form.reply", { requestID, answer }, options).then(
                  () => {},
                  replyFailure,
                )}
              onCancel={() =>
                rpc.call("form.cancel", { requestID }, options).then(() => {})}
            />
          )}
      </SessionProvider>
      <Toasts model={toast.model} onMore={() => {}} />
    </section>
  );
}
