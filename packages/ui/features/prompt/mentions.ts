// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptRegistry } from "../../registries/prompt.ts";
import {
  type CatalogOwner,
  catalogReadFeedback,
  type DirectoryCatalogLease,
  resolveActiveDirectoryCatalog,
} from "@otk/client";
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
      "activeDirectoryCatalog",
      "frecencyCatalog",
      "fail",
      "change",
      "rpc",
      "sessionID",
      "focus",
    ],
    create: (ctx) => {
      const views = new WeakMap<
        DirectoryCatalogLease,
        {
          files: CatalogOwner<
            import("@otk/protocol").DirectoryCatalogKinds["files"]
          >;
          agents: CatalogOwner<
            import("@otk/protocol").DirectoryCatalogKinds["agents"]
          >;
          resources: CatalogOwner<
            import("@otk/protocol").DirectoryCatalogKinds["resources"]
          >;
        }
      >();
      const activeLease = () => resolveActiveDirectoryCatalog(ctx);
      let retainingFiles = false;
      let retainedLease: DirectoryCatalogLease | undefined;
      let releaseFiles: (() => void) | undefined;
      function syncFileRetain(lease: DirectoryCatalogLease | undefined) {
        if (lease === retainedLease) return;
        releaseFiles?.();
        retainedLease = lease;
        releaseFiles = lease?.retainFiles?.();
      }
      const leaseViews = () => {
        const lease = activeLease();
        if (!lease) return undefined;
        let cached = views.get(lease);
        if (!cached) {
          cached = {
            files: lease.view("files"),
            agents: lease.view("agents"),
            resources: lease.view("resources"),
          };
          views.set(lease, cached);
        }
        return cached;
      };
      return {
        source: {
          feedback: () => {
            const current = leaseViews();
            return [
              catalogReadFeedback(current?.files, "files", ctx.fail),
              catalogReadFeedback(current?.agents, "agents", ctx.fail),
              ...(ctx.supports("resources")
                ? [
                  catalogReadFeedback(
                    current?.resources,
                    "resources",
                    ctx.fail,
                  ),
                ]
                : []),
            ].filter((value) => value !== undefined);
          },
          trigger(input, caret) {
            const token = trigger(input, caret);
            return token?.kind === "mention" ? token : undefined;
          },
          revision: () => [
            ctx.supports("resources"),
            activeLease()?.state.catalog?.revision,
            ctx.frecencyCatalog?.revision,
          ],
          retain() {
            retainingFiles = true;
            syncFileRetain(activeLease());
            return () => {
              retainingFiles = false;
              syncFileRetain(undefined);
            };
          },
          options: (token) => {
            const lease = activeLease();
            // A typed mention can stay open while its directory lease changes.
            if (retainingFiles) syncFileRetain(lease);
            const current = leaseViews();
            // File discovery belongs to an actual mention, never composer mount.
            // Kind publications advance the source revision independently, so a
            // slow resource catalog cannot hold completed file/agent suggestions.
            void Promise.all([
              current?.files.settle(),
              current?.agents.settle(),
              ...(ctx.supports("resources")
                ? [current?.resources.settle()]
                : []),
            ]).catch(ctx.fail);
            const catalog = lease?.state.catalog;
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
