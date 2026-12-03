// SPDX-License-Identifier: LGPL-3.0-only
import { attachmentFailure, RequestFailure } from "@otk/client";
import { onSettled } from "solid-js";
import type { PromptRegistry } from "../../registries/prompt.ts";
import {
  attachChip,
  type Chip,
  insertChip,
} from "../../components/prompt/model.ts";
import { upload } from "../../components/prompt/attachments.ts";
import { AttachIcon } from "../../components/ChromeIcons.tsx";
import { ownedCommand } from "../../keyboard/context.tsx";
export function registerAttachmentsPrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "attachments",
    create: (ctx) => {
      let picker!: HTMLInputElement;
      const command = "prompt.attach";
      ownedCommand(ctx, {
        id: command,
        title: "Attach files",
        description: "Attach files - choose files to add to this draft.",
        category: "Prompt",
        context: { kind: "composer", order: 30 },
        enabled: () => !ctx.collapsed() && !ctx.props.suspended,
        run: () => picker.click(),
      });
      onSettled(() => {
        const unmount = ctx.mountDraftImageComposer?.({
          title: () => ctx.composerTarget?.().session ?? ctx.sessionID(),
          draft: () => ctx.props.value,
          collapsed: ctx.collapsed,
          suspended: () => !!ctx.props.suspended,
          change: ctx.change,
          settle: ctx.settleDraft,
          focus: () => {
            ctx.focus();
            ctx.change((draft) => draft, (draft) => draft.input.length);
          },
        });
        return () => {
          unmount?.();
          if (picker) picker.value = "";
        };
      });
      return {
        action: () => ({
          key: "attach",
          needsInput: true,
          label: () => "Attach files",
          icon: () => <AttachIcon />,
          control: ctx.commands.control(command, undefined, {
            target: { label: "Attachments" },
            shown: () => true,
            unshown: "The file picker did not open.",
            recovery: "Try opening the file picker again",
          }),
        }),
        overlay: () => (
          <input
            ref={(element) => {
              picker = element;
            }}
            type="file"
            multiple
            hidden
            aria-label="Attachments"
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              void ctx.acceptFiles(files).catch(ctx.fail);
            }}
          />
        ),
        openChip: (chip) => {
          if (chip.part.kind === "text") {
            ctx.change((current) => {
              const found = current.chips.find((value) => value.id === chip.id);
              return found?.part.kind === "text"
                ? {
                  ...current,
                  editor: { chipID: found.id, text: found.part.text },
                }
                : current;
            });
          } else ctx.focus();
        },
        async drop(items) {
          if (!items.length) return;
          const uploads: { file: File; id: string }[] = [];
          let { start: caret } = ctx.selection();
          const { end } = ctx.selection();
          ctx.change((current) => {
            let draft = current;
            for (const [index, file] of items.entries()) {
              const label = file.type === "application/pdf"
                ? "PDF"
                : file.type.startsWith("image/")
                ? "Image"
                : "File";
              const count = draft.chips.filter((chip) =>
                chip.label.startsWith(
                  label === "Image" ? "Image " : `[${label} `,
                ) ||
                label === "Image" && chip.label.startsWith("[Image ")
              ).length + 1;
              const before = new Set(draft.chips.map((chip) => chip.id));
              const part = {
                kind: "file",
                source: "upload",
                name: file.name,
                mime: file.type || "application/octet-stream",
                dataBase64: "",
              } as const;
              draft = label === "Image"
                ? attachChip(draft, `Image ${count}`, part)
                : insertChip(
                  draft,
                  caret,
                  index ? caret : end,
                  `[${label} ${count}]`,
                  part,
                );
              const chip = draft.chips.find((chip) => !before.has(chip.id))!;
              draft = {
                ...draft,
                chips: draft.chips.map((item) =>
                  item.id === chip.id ? { ...item, pending: true } : item
                ),
              };
              uploads.push({ file, id: chip.id });
              if (chip.end !== undefined) caret = chip.end + 1;
            }
            return draft;
          }, () => caret);
          for (const { file, id } of uploads) {
            const patch = (value: Partial<Chip>) =>
              ctx.settleDraft((current) =>
                current.chips.some((chip) => chip.id === id)
                  ? {
                    ...current,
                    chips: current.chips.map((chip) =>
                      chip.id === id ? { ...chip, ...value } : chip
                    ),
                  }
                  : current
              );
            try {
              const part = await upload(file);
              patch({ part, pending: false });
            } catch (error) {
              if (
                error instanceof RequestFailure &&
                error.failure.code === "attachment.upload-size"
              ) {
                patch({ pending: false, validation: "upload-size" });
                continue;
              }
              const failure = attachmentFailure(error, file.name);
              patch({
                pending: false,
                error: failure,
              });
              if (failure) ctx.fail(failure);
            }
          }
        },
      };
    },
  });
}
