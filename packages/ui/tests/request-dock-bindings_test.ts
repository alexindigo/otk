// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assertEquals, assertStrictEquals } from "@std/assert";
import { type QuestionResponse, RequestLifetimes } from "@otk/client";
import type {
  FormRequest,
  PermissionRequest,
  QuestionRequest,
} from "@otk/protocol";
import { createRoot, flush } from "solid-js";
import {
  bindFormDock,
  bindPermissionDock,
  bindQuestionDock,
} from "../features/request-dock-bindings.ts";

function questionInputs() {
  const request: QuestionRequest = {
    id: "q",
    sessionID: "s",
    questions: [{
      text: "Continue?",
      options: [{ label: "Yes" }],
      multiple: false,
      custom: true,
    }],
  };
  const requests = new RequestLifetimes(undefined, undefined, "server");
  requests.receive({ op: "question.upsert", request });
  let listener: (() => void) | undefined;
  let response: QuestionResponse | undefined;
  const mounted = createRoot((dispose) => ({
    dispose,
    input: bindQuestionDock(() => request, {
      requests,
      questionResponse: () => response,
      observeQuestionResponse: (next) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    }),
  }));
  try {
    flush();
    assertEquals(mounted.input.identity.id, request.id);
    assertStrictEquals(mounted.input.form, requests.questionForm(request));
    mounted.input.form.typeOwn(0, "Retain this answer");
    flush();
    assertEquals(requests.questionForm(request).answers(), [[
      "Retain this answer",
    ]]);
    response = { state: "sending", answers: [["Retain this answer"]] };
    listener?.();
    flush();
    assertEquals(mounted.input.response, response);
  } finally {
    mounted.dispose();
  }
  assertEquals(listener, undefined);
}

function permissionInputs() {
  const request: PermissionRequest = {
    id: "p",
    sessionID: "s",
    kind: "generic",
    title: "Access",
    patterns: [],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "Access" },
    time: 1,
  };
  const requests = new RequestLifetimes(undefined, undefined, "server");
  requests.receive({ op: "permission.upsert", request });
  requests.draft("permission", request.id, "Kept");
  const mounted = createRoot((dispose) => ({
    dispose,
    input: bindPermissionDock(request, { requests }),
  }));
  try {
    flush();
    assertEquals(mounted.input.message, "Kept");
    assertEquals(mounted.input.server, "server");
    mounted.input.onMessage("Declined for now");
    flush();
    assertEquals(requests.draft("permission", request.id), "Declined for now");
    assertEquals(mounted.input.message, "Declined for now");
  } finally {
    mounted.dispose();
  }
}

async function formInputs() {
  const request: FormRequest = {
    id: "f",
    title: "Choose",
    directory: "/project",
    owner: { kind: "session", sessionID: "s" },
    fields: [{ key: "value", type: "string", title: "Value" }],
  };
  function mount() {
    return createRoot((dispose) => ({
      dispose,
      input: bindFormDock(() => request),
    }));
  }
  const first = mount();
  try {
    first.input.form.text("value", "Draft");
    flush();
    // The store publishes its retained snapshot after the committed edit.
    await Promise.resolve();
  } finally {
    first.dispose();
  }
  const next = mount();
  try {
    assertEquals(next.input.form.derive().answer, { value: "Draft" });
    next.input.onSettled();
  } finally {
    next.dispose();
  }
  const after = mount();
  try {
    assertEquals(after.input.form.derive().answer, {});
  } finally {
    after.dispose();
  }
}

function formConnection() {
  const request: FormRequest = {
    id: "connected",
    title: "Choose",
    directory: "/project",
    owner: { kind: "session", sessionID: "s" },
    fields: [],
  };
  let connected = false;
  const mounted = createRoot((dispose) => ({
    dispose,
    input: bindFormDock(() => request, undefined, {
      requestConnected: () => connected,
    }),
  }));
  try {
    assertEquals(mounted.input.connected, false);
    connected = true;
    assertEquals(mounted.input.connected, true);
    connected = false;
    assertEquals(mounted.input.connected, false);
  } finally {
    mounted.dispose();
  }
}

if (import.meta.main) {
  formConnection();
  questionInputs();
  permissionInputs();
  await formInputs();
} else {
  Deno.test("request dock coordinators bind retained input and release presentation", async function requestDockBindings() {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
