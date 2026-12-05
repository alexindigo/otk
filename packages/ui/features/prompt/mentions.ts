// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptRegistry } from "../../registries/prompt.ts";
import { catalogReadFeedback } from "@otk/client";
import { editDraft, insertChip } from "../../components/prompt/model.ts";
import {
  mentionOptions,
  trigger,
} from "../../components/prompt/autocomplete.ts";
export function registerMentionsPrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "mentions",
    ports: [
      "supports",
      "directoryCatalog",
      "frecencyCatalog",
      "fail",
      "change",
      "rpc",
      "sessionID",
      "focus",
    ],
    create: (ctx) => {
      const files = ctx.directoryCatalog?.view("files");
      const agents = ctx.directoryCatalog?.view("agents");
      const resources = ctx.directoryCatalog?.view("resources");
      return {
        source: {
          feedback: () =>
            [
              catalogReadFeedback(files, "files", ctx.fail),
              catalogReadFeedback(agents, "agents", ctx.fail),
              ...(ctx.supports("resources")
                ? [catalogReadFeedback(resources, "resources", ctx.fail)]
                : []),
            ].filter((value) => value !== undefined),
          trigger(input, caret) {
            const token = trigger(input, caret);
            return token?.kind === "mention" ? token : undefined;
          },
          revision: () => [
            ctx.supports("resources"),
            ctx.directoryCatalog?.state.catalog?.revision,
            ctx.frecencyCatalog?.revision,
          ],
          retain: () => ctx.directoryCatalog?.retainFiles?.(),
          options: (token) => {
            // File discovery belongs to an actual mention, never composer mount.
            // Kind publications advance the source revision independently, so a
            // slow resource catalog cannot hold completed file/agent suggestions.
            void Promise.all([
              files?.settle(),
              agents?.settle(),
              ...(ctx.supports("resources") ? [resources?.settle()] : []),
            ]).catch(ctx.fail);
            const catalog = ctx.directoryCatalog?.state.catalog;
            return Promise.resolve(mentionOptions({
              files: catalog?.values.files?.value ?? [],
              agents: catalog?.values.agents?.value?.filter((agent) =>
                agent.mention
              ) ?? [],
              resources: ctx.supports("resources")
                ? catalog?.values.resources?.value ?? []
                : [],
              frecency: ctx.frecencyCatalog?.entries ?? [],
              scores: ctx.frecencyCatalog?.scores,
              directory: catalog?.directory ?? "",
              paths: catalog?.paths,
            }, token.query));
          },
          select(token, option, expand) {
            if (expand && option.directory) {
              ctx.change((current) =>
                editDraft(
                  current,
                  current.input.slice(0, token.start) +
                    `@${option.path!.replace(/\/$/, "")}/` +
                    current.input.slice(token.end),
                ), token.start + option.path!.replace(/\/$/, "").length + 2);
              return;
            }
            if (option.part) {
              ctx.change((current) =>
                insertChip(
                  current,
                  token.start,
                  token.end,
                  `@${option.label}`,
                  option.part!,
                ), token.start + option.label.length + 2);
              if (option.path) {
                void ctx.rpc("frecency.bump", {
                  sessionID: ctx.sessionID(),
                  path: option.path,
                }).catch(ctx.fail);
              }
            }
            ctx.focus("pick");
          },
        },
      };
    },
  });
}
