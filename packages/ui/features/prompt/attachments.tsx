// SPDX-License-Identifier: LGPL-3.0-only
import { attachmentFailure, RequestFailure } from "@otk/client";
import { nextImageAttachmentName, safeChipInsertionOffset } from "@otk/client";
import type {
  ComposerBindings,
  PromptRegistry,
} from "../../registries/prompt.ts";
import type { ImageDialogInput } from "../../components/parts/FilePart.tsx";
import {
  type Chip,
  draftImageSource,
  insertChip,
} from "../../components/prompt/model.ts";
import { upload } from "../../components/prompt/attachments.ts";

export async function openAttachmentChip(
  ctx: Pick<ComposerBindings, "commands" | "change" | "focus">,
  chip: Chip,
  remove: () => void,
) {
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
    return;
  }
  const source = draftImageSource(chip.part);
  if (!source) {
    ctx.focus("draft-edit");
    return;
  }
  await ctx.commands.run("dialog.open", {
    id: "image",
    input: {
      ...source,
      facts: "In your draft",
      removeFromPrompt(close) {
        remove();
        close();
      },
    } satisfies ImageDialogInput,
  });
}

export function registerAttachmentsPrompt(prompt: PromptRegistry): void {
  prompt.enableComposer("attach");
  prompt.register({
    id: "attachments",
    ports: [
      "mount",
      "mountDraftImageComposer",
      "composerTarget",
      "sessionID",
      "props",
      "collapsed",
      "change",
      "settleDraft",
      "focus",
      "selection",
      "fail",
      "commands",
    ],
    create: (ctx) => {
      ctx.mount(() =>
        ctx.mountDraftImageComposer?.({
          title: () => ctx.composerTarget?.().session ?? ctx.sessionID(),
          draft: () => ctx.props.value,
          collapsed: ctx.collapsed,
          suspended: () => !!ctx.props.suspended,
          change: ctx.change,
          settle: ctx.settleDraft,
          focus: () => {
            ctx.focus("draft-edit");
            ctx.change((draft) => draft, (draft) => draft.input.length);
          },
        })
      );
      return {
        openChip: (chip, remove) => openAttachmentChip(ctx, chip, remove),
        async drop(items) {
          if (!items.length) return;
          const uploads: { file: File; id: string; name: string }[] = [];
          let { start: caret } = ctx.selection();
          const { end } = ctx.selection();
          ctx.change(function insertAttachments(current) {
            let draft = current;
            for (const [index, file] of items.entries()) {
              const label = file.type === "application/pdf"
                ? "PDF"
                : file.type.startsWith("image/")
                ? "Image"
                : "File";
              const count = draft.chips.filter((chip) =>
                chip.label.startsWith(`[${label} `)
              ).length + 1;
              const name = label === "Image"
                ? nextImageAttachmentName(
                  draft.chips,
                  file.name,
                  file.type || "image/png",
                )
                : file.name || "attachment";
              const before = new Set(draft.chips.map((chip) =>
                chip.id
              ));
              const part = {
                kind: "file",
                source: "upload",
                name,
                mime: file.type || "application/octet-stream",
                dataBase64: "",
              } as const;
              const insertAt = safeChipInsertionOffset(
                draft.chips,
                Math.max(caret, index ? caret : end),
              );
              draft = label === "Image"
                ? insertChip(draft, insertAt, insertAt, `@${name}`, part)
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
              uploads.push({ file, id: chip.id, name });
              if (chip.end !== undefined) caret = chip.end + 1;
            }
            return draft;
          }, () => caret);
          for (const { file, id, name } of uploads) {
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
              const part = await upload(file, name);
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
