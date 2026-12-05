// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  notificationFailure,
  operationFailure,
  operationFailureNote,
  RequestFailure,
} from "@otk/client";
import { toastMeta } from "../features/notify/meta.ts";

const target = {
  sidecarId: "remote sidecar",
  sessionID: "session-id",
  label: "Draft review",
};
const receipt = operationFailureNote(operationFailure(
  new RequestFailure({
    code: "native.unknown",
    retry: "none",
    diagnosticID: "send-status",
    facts: { target, action: "session.prompt" },
  }),
))!;
const location = {
  project: { name: "OTK", color: "#a35386" },
  task: "Release",
  session: target.label,
};

Deno.test("toast meta borrows the captured project and opens the exact send target", () => {
  const note = { ...receipt, location };
  const meta = toastMeta(note, notificationFailure(note));
  assertEquals(meta.location, location);
  assertEquals(meta.session, "Draft review");
  assertEquals(meta.href, "#/remote%20sidecar/session-id");
  assertEquals(meta.open, note.actions[0]);
});

Deno.test("toast meta keeps the session URL without the linked record's failure detail", () => {
  const note = {
    ...receipt,
    detail: undefined,
    body: "The native rejected the prompt",
    referenceOnly: true,
    location,
  };
  const meta = toastMeta(note, notificationFailure(note));
  assertEquals(meta.location, location);
  assertEquals(meta.href, "#/remote%20sidecar/session-id");
  assertEquals(meta.headingTarget, target.label);
});

Deno.test("toast meta keeps one target when task and session have the same label", () => {
  const note = { ...receipt, location: { ...location, task: target.label } };
  const meta = toastMeta(note, notificationFailure(note));
  assertEquals(meta.session, undefined);
  assertEquals(meta.location?.task, target.label);
  assertEquals(meta.href, "#/remote%20sidecar/session-id");
});

Deno.test("toast meta preserves the known target without inventing a project or linking an unknown session", () => {
  const known = toastMeta(receipt, notificationFailure(receipt));
  assertEquals(known.location, undefined);
  assertEquals(known.headingTarget, target.label);
  assertEquals(known.href, "#/remote%20sidecar/session-id");
  const unknown = toastMeta({
    ...receipt,
    operation: { ...receipt.operation, label: undefined },
  }, notificationFailure(receipt));
  assertEquals(unknown.unknownSession, target.sessionID);
  assertEquals(unknown.headingTarget, "Unknown session");
  assertEquals(unknown.open, undefined);
  assertEquals(unknown.href, undefined);
});

Deno.test("toast meta preserves the default pending Open offer without a session URL", () => {
  const pending = {
    label: "New session",
    command: "session.open-pending",
    default: true,
  };
  const note = {
    ...receipt,
    location,
    actions: [
      ...receipt.actions.map((offer) => ({ ...offer, default: false })),
      pending,
    ],
  };
  const meta = toastMeta(note, notificationFailure(note));
  assertEquals(meta.open, pending);
  assertEquals(meta.href, undefined);
});
