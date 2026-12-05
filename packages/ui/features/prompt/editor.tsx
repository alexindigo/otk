// SPDX-License-Identifier: LGPL-3.0-only
import { commandHints } from "../../keyboard/context.tsx";
import { tooltip } from "../../components/tooltip.ts";
import { createEffect, createMemo, onSettled } from "solid-js";
import type { PromptRegistry } from "../../registries/prompt.ts";
import { editorSave } from "../../components/prompt/model.ts";
import Editor from "../../components/prompt/Editor.tsx";
import { ownedCommand } from "../../keyboard/context.tsx";
import type { DialogRegistry } from "../../registries/shell.ts";
import { PencilIcon } from "../../components/ChromeIcons.tsx";
import { draftEditorDirty } from "@otk/client";
type EditorInput = Parameters<typeof Editor>[0] & { dirty: boolean };
export function registerEditorDialog(dialogs: DialogRegistry): void {
  dialogs.register<EditorInput>({
    id: "editor",
    size: "editor",
    title: (input) => input.title,
    commandId: "editor",
    dirty: (input) => input.dirty,
    pending: (input) => !!input.readonly,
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
      "focus",
      "fail",
      "active",
    ],
    create: (ctx) => {
      const hints = commandHints(ctx);
      let dialog: { close(): void } | undefined;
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
          ctx.change((current) => ({
            ...current,
            editor: { text: input?.text ?? current.input },
          }));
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
          () => !ctx.collapsed() && !!ctx.props.value.editor,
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
            if (opened) {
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
                if (ctx.active()) dialog = handle;
                else handle.close();
              }).catch(ctx.fail);
            }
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
