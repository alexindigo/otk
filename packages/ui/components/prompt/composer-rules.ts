// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ComposerMode,
  ComposerSource,
  Draft,
  DraftSelection,
} from "@otk/client";

export type PickerPhase =
  | "unsupported"
  | "first-loading"
  | "ready"
  | "refreshing"
  | "failed";

export function pickerCatalogStatus(
  phase: PickerPhase,
  selectable: boolean,
  loadingCopy: string,
): { text?: string; action?: "Refresh" | "Retry" } {
  switch (phase) {
    case "unsupported":
      return {};
    case "first-loading":
      return { text: loadingCopy };
    case "refreshing":
      return { text: "Updating..." };
    case "failed":
      return selectable
        ? { action: "Refresh" }
        : { text: "Choices unavailable", action: "Retry" };
    case "ready":
      return selectable
        ? { action: "Refresh" }
        : { text: "No choices reported", action: "Retry" };
  }
}

export function editorIsReady(
  editable: boolean,
  editor: Draft["editor"],
): boolean {
  return editable && !editor;
}

export function becameEditorReady(ready: boolean, previous?: boolean): boolean {
  return ready && previous === false;
}

export function composerPlaceholder(override?: string): string {
  return override ?? "Ask for a change, @ to add files, / for commands";
}

export function composerSendSource(shortcut?: string): "enter" | "shortcut" {
  return shortcut?.toLowerCase() === "enter" ? "enter" : "shortcut";
}

export function insertComposerNewline(range: DraftSelection) {
  return { kind: "replace", range, text: "\n" } as const;
}

const submitFaces = {
  join: {
    kind: "join",
    class: "otk-primary otk-join-conversation",
    action: undefined,
  },
  stop: {
    kind: "stop",
    class: "otk-primary otk-stop-button",
    action: "stop",
  },
  send: {
    kind: "send",
    class: "otk-primary otk-send-button",
    action: undefined,
  },
} as const;

export function submitFace(join: boolean, stop: boolean) {
  return submitFaces[join ? "join" : stop ? "stop" : "send"];
}

export function submitRoute(
  suspended: boolean,
  collapsed: boolean,
  mode?: ComposerMode,
): Extract<ComposerSource, "button" | "interrupt"> | "join" | undefined {
  if (suspended) return;
  if (collapsed) return "join";
  return mode === "stop" ? "interrupt" : "button";
}

export function stopHelp(
  armed: boolean,
  confirmation: string,
  command?: string,
  key?: string,
): string {
  return armed
    ? confirmation
    : [command, key && `Press ${key} twice to interrupt.`].filter(Boolean).join(
      " ",
    );
}

export function composerAnnouncementProgress(
  sessionProgress: string | undefined,
  sending: boolean,
): string | undefined {
  return sessionProgress || (sending ? "Sending" : undefined);
}

export function submitControlHelp(
  armed: boolean,
  confirmation: string,
  help?: string,
  stopKey?: string,
  commandProgress?: string,
): string {
  return [stopHelp(armed, confirmation, help, stopKey), commandProgress]
    .filter(Boolean).join(" ");
}

export function primaryIsBusy(state: { pending: boolean }): "true" | "false" {
  return state.pending ? "true" : "false";
}
