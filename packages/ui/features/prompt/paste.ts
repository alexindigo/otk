// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptRegistry } from "../../registries/prompt.ts";
import { serverPath } from "../../components/prompt/attachments.ts";
import {
  inlineChip,
  insertChip,
  pasteLabel,
  replaceDraftRange,
} from "@otk/client";
import { summarizePaste } from "../../components/prompt/paste.ts";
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
    create: (ctx) => ({
      async paste(event) {
        const data = event.clipboardData;
        if (!data) return;
        event.preventDefault();
        if (data.files.length) return ctx.acceptFiles(Array.from(data.files));
        const text = data.getData("text/plain").replace(/\r\n?/g, "\n"),
          { start, end } = ctx.selection();
        const summarized = summarizePaste(text, ctx.prefs().pasteSummary);
        let prior: import("@otk/client").Draft;
        const newChipCaret = (draft: import("@otk/client").Draft) => {
          const chip = draft.chips.find((chip) =>
            !prior.chips.some((old) => old.id === chip.id)
          );
          return chip && inlineChip(chip) ? chip.end + 1 : undefined;
        };
        const draft = ctx.change(
          (current) => {
            prior = current;
            return summarized
              ? insertChip(current, start, end, pasteLabel(text.trim()), {
                kind: "text",
                text: text.trim(),
              })
              : replaceDraftRange(current, start, end, text).draft;
          },
          summarized ? newChipCaret : start + text.length,
        );
        const path = serverPath(text);
        const matches = await resolvePastedPath(ctx, path);
        if (!ctx.active()) return;
        if (path && matches.some((file) => file.path === path)) {
          ctx.settleDraft(
            (current) => {
              prior = current;
              return current === draft
                ? insertChip(
                  current,
                  start,
                  start + text.length,
                  `@${path}`,
                  {
                    kind: "file",
                    source: "path",
                    path,
                  },
                )
                : current;
            },
            newChipCaret,
          );
        }
      },
    }),
  });
}
