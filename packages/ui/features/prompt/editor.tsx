// SPDX-License-Identifier: LGPL-3.0-only
import { commandHints } from "../../keyboard/context.tsx";
import { tooltip } from "../../components/tooltip.ts";
import { createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { PromptRegistry } from "../../registries/prompt.ts";
import { editorSave } from "../../components/prompt/model.ts";
import Editor from "../../components/prompt/Editor.tsx";
import { ownedCommand } from "../../keyboard/context.tsx";
import type { DialogRegistry } from "../../registries/shell.ts";
import { PencilIcon } from "../../components/ChromeIcons.tsx";
import {
  type Chip,
  draftCaret,
  draftEditorDirty,
  editorDraftView,
  editorOpenDraft,
} from "@otk/client";
import type { PromptTextControl } from "../../components/prompt/PromptText.tsx";
import {
  createEditorDialogResume,
  createEditorDraftBindings,
  openEditorAttachmentChip,
} from "./editor-draft.ts";
type EditorInput = Parameters<typeof Editor>[0] & {
  dirty: boolean;
  ended?(): void;
};
export function registerEditorDialog(dialogs: DialogRegistry): void {
  dialogs.register<EditorInput>({
    id: "editor",
    size: "editor",
    title: (input) => input.title,
    commandId: "editor",
    dirty: (input) => input.dirty,
    pending: (input) => !!input.readonly,
    ended: (input) => input.ended?.(),
    dismiss: (input) => {
      if (!input.readonly) input.onCancel();
    },
    component: (props) => (
      <Editor
        {...props.input}
        onCancel={props.requestDismiss}
        initialFocus={props.initialFocus}
      />
    ),
  });
}
export function registerEditorPrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "editor",
    ports: [
      "commands",
      "keyboard",
      "own",
      "collapsed",
      "props",
      "change",
      "captureDraftWriter",
      "prefs",
      "focus",
      "fail",
      "active",
    ],
    create: (ctx) => {
      const hints = commandHints(ctx);
      let dialog: { close(): void } | undefined;
      const [previewing, setPreviewing] = createSignal(false);
      ctx.own(() => dialog?.close());
      const open = ownedCommand(ctx, {
        id: "prompt.editor",
        title: "Edit prompt",
        description: "Prompt editor - open a larger editor for this draft.",
        category: "Prompt",
        context: { kind: "composer", order: 20 },
        name: "editor",
        arguments: {
          type: "object",
          optional: true,
          rest: "text",
          properties: { text: { type: "string", optional: true } },
        },
        enabled: () => !ctx.collapsed() && !ctx.props.suspended,
        run: (_context, input?: { text?: string }) => {
          ctx.change((current) => editorOpenDraft(current, input?.text));
        },
      });
      const save = ownedCommand(ctx, {
        id: "prompt.editor.save",
        title: "Save editor",
        category: "Prompt",
        enabled: () => !ctx.props.suspended,
        run: () => {
          ctx.change(editorSave);
          dialog?.close();
          ctx.focus("draft-edit");
        },
      });
      const cancel = ownedCommand(ctx, {
        id: "prompt.editor.cancel",
        title: "Cancel editor",
        category: "Prompt",
        enabled: () => !ctx.props.suspended,
        run: () => {
          ctx.change((current) => ({ ...current, editor: undefined }));
          dialog?.close();
          ctx.focus("draft-edit");
        },
      });
      ctx.own(
        ctx.keyboard.layer(
          "prompt.editor.cancel",
          () => !ctx.collapsed() && !!ctx.props.value.editor && !previewing(),
          25,
        ),
      );
      // The buffer republishes on input and draft readback. Neither starts a
      // new invocation while this editor remains presented.
      const presented = createMemo(() =>
        !ctx.collapsed() && !!ctx.props.value.editor
      );
      onSettled(() => {
        createEffect(
          presented,
          (opened) => {
            if (!opened) return;
            let current = true;
            let text: PromptTextControl | undefined;
            const resume = createEditorDialogResume(
              () => current && ctx.active() && presented(),
              () => {
                setPreviewing(false);
                presentEditor();
              },
            );
            const selection = () =>
              text?.selection() ??
                draftCaret(editorDraftView(ctx.props.value).input.length);
            const bindings = createEditorDraftBindings(
              ctx,
              selection,
              (range) => text?.select(range),
              () => ctx.prefs().pasteSummary,
            );
            function removeChip(chip: Chip) {
              text?.select(
                bindings.edit({ kind: "remove", id: chip.id }, selection()),
              );
            }
            function openChip(chip: Chip) {
              setPreviewing(true);
              return openEditorAttachmentChip(
                {
                  commands: ctx.commands,
                  change: ctx.change,
                  focus: ctx.focus,
                  readonly: () => !!ctx.props.suspended,
                },
                chip,
                () => removeChip(chip),
                resume,
              ).catch((error) => {
                resume();
                throw error;
              });
            }
            function paste(event: ClipboardEvent) {
              if (ctx.props.suspended) {
                event.preventDefault();
                return;
              }
              void Promise.resolve(bindings.paste(event)).catch(ctx.fail);
            }
            function drop(event: DragEvent) {
              event.preventDefault();
              if (!ctx.props.suspended) {
                void bindings.drop(
                  Array.from(event.dataTransfer?.files ?? []),
                ).catch(ctx.fail);
              }
            }
            function presentEditor() {
              void ctx.commands.run<{ close(): void }>("dialog.open", {
                id: "editor",
                input: {
                  get title() {
                    return ctx.props.value.editor?.chipID
                      ? "Edit pasted text"
                      : "Edit prompt";
                  },
                  get value() {
                    return ctx.props.value.editor?.text ?? "";
                  },
                  get plain() {
                    return ctx.props.value.editor?.chipID !== undefined;
                  },
                  prompt: {
                    get value() {
                      return editorDraftView(ctx.props.value);
                    },
                    get editable() {
                      return !ctx.props.suspended;
                    },
                    placeholder: "Prompt",
                    control: (control: PromptTextControl) => text = control,
                    edit: bindings.edit,
                    caret() {},
                    onPaste: paste,
                    onDrop: drop,
                    onKeyDown() {},
                    onBlur() {},
                    onRepaint: (_previous: HTMLElement, apply: () => void) =>
                      apply(),
                    onOpen: openChip,
                    onRemove: removeChip,
                  },
                  get readonly() {
                    return ctx.props.suspended;
                  },
                  get dirty() {
                    return draftEditorDirty(ctx.props.value);
                  },
                  onChange: (text: string) =>
                    ctx.change((current) =>
                      current.editor
                        ? { ...current, editor: { ...current.editor, text } }
                        : current
                    ),
                  onSave: () => {
                    void save().catch(ctx.fail);
                  },
                  onCancel: () => {
                    void cancel().catch(ctx.fail);
                  },
                },
              }).then((handle) => {
                if (current && ctx.active()) dialog = handle;
                else handle.close();
              }).catch(ctx.fail);
            }
            presentEditor();
            return () => {
              current = false;
              setPreviewing(false);
            };
          },
        );
      });
      return {
        corner: () => (
          <button
            type="button"
            class="otk-icon-button"
            aria-label="Edit prompt"
            {...tooltip(hints.tooltip(open.commandId))}
            onClick={() => void open(undefined).catch(ctx.fail)}
          >
            <PencilIcon />
          </button>
        ),
      };
    },
  });
}
