// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  becameEditorReady,
  composerAnnouncementProgress,
  composerPlaceholder,
  composerSendSource,
  editorIsReady,
  insertComposerNewline,
  pickerCatalogStatus,
  primaryIsBusy,
  stopHelp,
  submitControlHelp,
  submitFace,
  submitRoute,
} from "../components/prompt/composer-rules.ts";

Deno.test("catalog progress never advertises an empty result or retry", () => {
  const loading = "Loading model variants...";
  for (const selectable of [false, true]) {
    assertEquals(pickerCatalogStatus("first-loading", selectable, loading), {
      text: loading,
    });
    assertEquals(pickerCatalogStatus("refreshing", selectable, loading), {
      text: "Updating...",
    });
  }
  assertEquals(pickerCatalogStatus("ready", false, loading), {
    text: "No choices reported",
    action: "Retry",
  });
  assertEquals(pickerCatalogStatus("failed", false, loading), {
    text: "Choices unavailable",
    action: "Retry",
  });
  assertEquals(pickerCatalogStatus("ready", true, loading), {
    action: "Refresh",
  });
});

Deno.test("editorIsReady requires an editable inline editor", () => {
  assertEquals(editorIsReady(true, undefined), true);
  assertEquals(editorIsReady(false, undefined), false);
  assertEquals(editorIsReady(true, { text: "Draft" }), false);
});

Deno.test("becameEditorReady does not replay autofocus on draft publication", () => {
  assertEquals(becameEditorReady(true, true), false);
  assertEquals(becameEditorReady(true, undefined), false);
  assertEquals(becameEditorReady(true, false), true);
  assertEquals(becameEditorReady(false, true), false);
});

Deno.test("composerPlaceholder honors the supplied text", () => {
  assertEquals(
    composerPlaceholder("Run a shell command"),
    "Run a shell command",
  );
  assertEquals(
    composerPlaceholder(),
    "Ask for a change, @ to add files, / for commands",
  );
});

Deno.test("composerSendSource keeps bare Enter on the guarded route", () => {
  assertEquals(composerSendSource("Enter"), "enter");
  assertEquals(composerSendSource("Control+Enter"), "shortcut");
  assertEquals(composerSendSource(), "shortcut");
});

Deno.test("insertComposerNewline replaces the active selection", () => {
  const range = { start: 1, end: 3 };
  assertEquals(insertComposerNewline(range), {
    kind: "replace",
    range,
    text: "\n",
  });
});

Deno.test("submitFace uses the Stop marker only on the Stop face", () => {
  assertEquals(submitFace(false, true), {
    kind: "stop",
    class: "otk-primary otk-stop-button",
    action: "stop",
  });
  assertEquals(submitFace(false, false), {
    kind: "send",
    class: "otk-primary otk-send-button",
    action: undefined,
  });
  assertEquals(submitFace(true, true).kind, "join");
});

Deno.test("submitFace preserves the identity of an unchanged face", () => {
  assertStrictEquals(submitFace(false, true), submitFace(false, true));
  assertStrictEquals(submitFace(true, true), submitFace(true, false));
  assertStrictEquals(submitFace(false, false), submitFace(false, false));
});

Deno.test("submitRoute dispatches Stop through the shared interrupt action", () => {
  assertEquals(submitRoute(false, false, "stop"), "interrupt");
  assertEquals(submitRoute(false, false, "send"), "button");
  assertEquals(submitRoute(false, true, "stop"), "join");
  assertEquals(submitRoute(true, false, "stop"), undefined);
});

Deno.test("stopHelp shows the mapped shortcut and armed confirmation", () => {
  assertEquals(
    stopHelp(false, "Again", "Current reply", "Escape"),
    "Current reply Press Escape twice to interrupt.",
  );
  assertEquals(stopHelp(true, "Again", "Current reply", "Escape"), "Again");
  assertEquals(stopHelp(false, "Again", "Current reply"), "Current reply");
});

Deno.test("submitControlHelp preserves armed and command feedback independently of the face", () => {
  assertEquals(submitControlHelp(false, "Esc again", "Queue"), "Queue");
  assertEquals(submitControlHelp(true, "Esc again", "Queue"), "Esc again");
  assertEquals(
    submitControlHelp(false, "Esc again", "Stop", "Esc", "Running command"),
    "Stop Press Esc twice to interrupt. Running command",
  );
  assertEquals(
    submitControlHelp(true, "Esc again", "Stop", "Esc", "Running command"),
    "Esc again Running command",
  );
});

Deno.test("composerAnnouncementProgress retains independent view feedback", () => {
  assertEquals(
    composerAnnouncementProgress("Saving viewed conversation", false),
    "Saving viewed conversation",
  );
  assertEquals(composerAnnouncementProgress(undefined, true), "Sending");
  assertEquals(composerAnnouncementProgress(undefined, false), undefined);
});

Deno.test("primaryIsBusy ignores unrelated progress receipts", () => {
  const state = { pending: false, progress: "Saving viewed conversation" };
  assertEquals(primaryIsBusy(state), "false");
  assertEquals(primaryIsBusy({ pending: true }), "true");
});
