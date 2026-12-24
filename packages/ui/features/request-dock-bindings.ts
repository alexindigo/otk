// SPDX-License-Identifier: LGPL-3.0-only
import {
  createForm,
  createQuestionForm,
  forgetForm,
  requestDisclosureIdentity,
  type RequestLifetimes,
} from "@otk/client";
import type {
  FormRequest,
  PermissionRequest,
  QuestionRequest,
} from "@otk/protocol";
import { createSignal } from "solid-js";
import type { SessionPorts } from "../registries/session.tsx";
import { bindRequestResponse } from "../components/request-response.ts";
import type { FormDockInputs } from "../components/FormDock.tsx";
import type { PermissionDockInputs } from "../components/PermissionDock.tsx";
import type { QuestionDockInputs } from "../components/QuestionDock.tsx";
import type { useOperationReporter } from "../keyboard/context.tsx";
import { solidState } from "../state/binding.ts";
import { bindFeedback } from "../state/feedback.ts";

/** Called inside the coordinator's keyed request lifetime, not the dock. */
export function bindQuestionDock(
  request: () => QuestionRequest,
  session: Pick<
    SessionPorts,
    | "requests"
    | "connected"
    | "requestConnected"
    | "questionResponse"
    | "observeQuestionResponse"
  >,
): QuestionDockInputs {
  const form = session.requests?.questionForm(request(), solidState) ??
    createQuestionForm(request(), solidState);
  const response = bindRequestResponse(
    () => session.questionResponse?.(request().id),
    session.observeQuestionResponse &&
      ((listener) => session.observeQuestionResponse!(listener)),
  );
  return {
    form,
    get identity() {
      return requestDisclosureIdentity(
        session.requests?.server,
        "question",
        request(),
      );
    },
    get response() {
      return response();
    },
    get connected() {
      return session.requestConnected?.() ?? session.connected?.();
    },
  };
}

export function bindPermissionDock(
  request: PermissionRequest,
  session: Pick<
    SessionPorts,
    "requests" | "connected" | "requestConnected" | "feedback" | "failureTarget"
  >,
  report?: ReturnType<typeof useOperationReporter>,
): PermissionDockInputs {
  const feedback = session.feedback;
  const operation = bindFeedback(() => feedback);
  const [message, changeMessage] = createSignal(
    (session.requests?.draft("permission", request.id) as string | undefined) ??
      "",
  );
  const response = bindRequestResponse(
    () => session.requests?.get("permission", request.id)?.response,
    (listener) => session.requests?.subscribe(listener) ?? (() => {}),
  );
  return {
    get server() {
      return session.requests?.server;
    },
    get connected() {
      return session.requestConnected?.() ?? session.connected?.();
    },
    get message() {
      return message();
    },
    get response() {
      return response();
    },
    get feedback() {
      return operation();
    },
    onMessage(value) {
      changeMessage(value);
      session.requests?.draft("permission", request.id, value);
    },
    onBeforeReply() {
      feedback?.clear();
    },
    onReplyFailure(error) {
      feedback?.fail(error);
      report?.(error, {
        actionLabel: "Sending permission response",
        target: session.failureTarget?.(),
      });
    },
  };
}

export function bindFormDock(
  request: () => FormRequest,
  retention?: RequestLifetimes,
  session?: Pick<SessionPorts, "connected" | "requestConnected">,
): FormDockInputs {
  const form = createForm(request(), solidState, retention);
  const response = bindRequestResponse(
    () => retention?.get("form", request().id)?.response,
    (listener) => retention?.subscribe(listener) ?? (() => {}),
  );
  return {
    form,
    get identity() {
      return requestDisclosureIdentity(retention?.server, "form", request());
    },
    get response() {
      return response();
    },
    // A spread would copy the value once and freeze it at mount.
    get connected() {
      return session?.requestConnected?.() ?? session?.connected?.();
    },
    onSettled() {
      forgetForm(request().id);
    },
  };
}
