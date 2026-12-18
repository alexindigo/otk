// SPDX-License-Identifier: LGPL-3.0-only
import type { ComposerFocusEvent } from "../../keyboard/focus.ts";
import type { PromptRegistry } from "../../registries/prompt.ts";
import { serverPath } from "../../components/prompt/attachments.ts";
import { type Draft, inlineChip, insertChip } from "@otk/client";
import { applyPastedText } from "../../components/prompt/paste.ts";
async function resolvePastedPath(
  ctx: {
    supports(capability: "files"): boolean;
    rpc(
      method: "find.files",
      params: { sessionID: string; query: string },
    ): Promise<readonly { path: string }[]>;
    sessionID(): string;
  },
  path: string | undefined,
): Promise<readonly { path: string }[]> {
  if (!path || !ctx.supports("files")) return [];
  try {
    return await ctx.rpc("find.files", {
      sessionID: ctx.sessionID(),
      query: path,
    });
  } catch {
    return [];
  }
}

export function registerPastePrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "paste",
    ports: [
      "commands",
      "mount",
      "focus",
      "acceptFiles",
      "selection",
      "prefs",
      "change",
      "supports",
      "rpc",
      "sessionID",
      "active",
      "settleDraft",
    ],
    create: (ctx) => {
      const insertPastedText = async (
        rawText: string,
        focusEvent?: ComposerFocusEvent,
      ) => {
        const text = rawText.replace(/\r\n?/g, "\n");
        const { start, end } = ctx.selection();
        let caret: number | undefined;
        const draft = ctx.change(
          (current) => {
            const applied = applyPastedText(
              current,
              text,
              start,
              end,
              ctx.prefs().pasteSummary,
            );
            caret = applied.caret;
            return applied.draft;
          },
          () => caret,
        );
        if (focusEvent) ctx.focus(focusEvent);
        const path = serverPath(text);
        const matches = await resolvePastedPath(ctx, path);
        if (!ctx.active()) return;
        if (
          path && caret !== undefined &&
          matches.some((file) => file.path === path)
        ) {
          const insertedStart = caret - text.length;
          let prior: Draft;
          ctx.settleDraft(
            (current) => {
              prior = current;
              return current === draft
                ? insertChip(
                  current,
                  insertedStart,
                  caret!,
                  `@${path}`,
                  {
                    kind: "file",
                    source: "path",
                    path,
                  },
                )
                : current;
            },
            (next) => {
              const chip = next.chips.find((chip) =>
                !prior.chips.some((old) => old.id === chip.id)
              );
              return chip && inlineChip(chip) ? chip.end + 1 : undefined;
            },
          );
        }
      };
      ctx.mount?.(() =>
        ctx.commands.register<{ text: string }, void>({
          id: "prompt.insert-terminal-selection",
          title: "Insert terminal selection in the draft",
          category: "Prompt",
          userFacing: false,
          arguments: {
            type: "object",
            properties: { text: { type: "string" } },
          },
          run: (_context, { text }) => {
            void insertPastedText(text, "terminal-add");
          },
        })
      );
      return {
        async paste(event) {
          const data = event.clipboardData;
          if (!data) return;
          event.preventDefault();
          if (data.files.length) {
            return ctx.acceptFiles(Array.from(data.files));
          }
          await insertPastedText(data.getData("text/plain"));
        },
      };
    },
  });
}
