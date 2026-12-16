// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PromptChoices,
  PromptContext,
  PromptRegistry,
} from "../../registries/prompt.ts";
import { createEffect, createSignal } from "solid-js";
import {
  type CatalogOwner,
  catalogReadFeedback,
  createHarnessCommands,
  type DirectoryCatalogLease,
  type DraftSendCapture,
  type SendOutcome,
} from "@otk/client";
import {
  commandOptions,
  parseCommand,
  trigger,
} from "../../components/prompt/autocomplete.ts";
import { editDraft } from "../../components/prompt/model.ts";
import type {
  CommandOption,
  ComposerInput,
  PromptPart,
  SkillOption,
} from "@otk/protocol";
/** The command input a catalog command or skill selection stands for. */
export function commandComposerInput(
  command: Pick<CommandOption, "name">,
  args: {
    arguments?: string;
    parts?: Extract<PromptPart, { kind: "file" }>[];
    skill?: Pick<SkillOption, "name" | "id">;
  },
  selection: PromptChoices,
): Extract<ComposerInput, { kind: "command" }> {
  return {
    kind: "command",
    command: command.name,
    ...(args.skill
      ? {
        skill: {
          name: args.skill.name,
          ...(args.skill.id ? { id: args.skill.id } : {}),
        },
      }
      : {}),
    arguments: args.arguments ?? "",
    ...selection,
    parts: args.parts ?? [],
  };
}

/** Shared ledger send for catalog commands and explicit skill selections. */
export async function submitPromptCommand(
  ctx: PromptContext<"send" | "ready" | "nextSelection" | "change">,
  command: CommandOption,
  args: {
    arguments?: string;
    selection?: PromptChoices;
    parts?: Extract<PromptPart, { kind: "file" }>[];
    skill?: SkillOption;
  } = {},
  origin: import("@otk/protocol").RequestOrigin = "composer",
  capture?: DraftSendCapture,
): Promise<SendOutcome> {
  if (!args.selection) await ctx.ready();
  const selection = args.selection ??
    ctx.nextSelection(ctx.change((draft) => draft)).input;
  return await ctx.send(
    commandComposerInput(command, args, selection),
    origin,
    capture,
  );
}
export function registerSlashPrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "slash",
    ports: [
      "mount",
      "commands",
      "active",
      "props",
      "supports",
      "own",
      "directoryCatalog",
      "activeDirectoryCatalog",
      "fail",
      "change",
      "settleDraft",
      "send",
      "ready",
      "nextSelection",
    ],
    create: (ctx) => {
      const views = new WeakMap<
        DirectoryCatalogLease,
        CatalogOwner<import("@otk/protocol").DirectoryCatalogKinds["commands"]>
      >();
      const activeLease = () =>
        ctx.activeDirectoryCatalog?.() ?? ctx.directoryCatalog;
      const commandView = () => {
        const lease = activeLease();
        if (!lease) return undefined;
        let cached = views.get(lease);
        if (!cached) {
          cached = lease.view("commands");
          views.set(lease, cached);
        }
        return cached;
      };
      const [revision, setRevision] = createSignal(0);
      ctx.mount(() =>
        ctx.commands.subscribe(() => setRevision((value) => value + 1))
      );
      const owner = createHarnessCommands(ctx.commands, {
        available: () =>
          ctx.active() && !ctx.props.suspended && ctx.props.connected &&
          ctx.supports("commands"),
        execute: (command, args, origin, capture) =>
          submitPromptCommand(ctx, command, args, origin, capture).then(
            () => {},
          ),
      });
      ctx.own(owner.dispose);
      let mounted = false;
      let registered: readonly CommandOption[] | undefined;
      const empty: readonly CommandOption[] = [];
      const supportsCommands = () =>
        typeof ctx.supports === "function" ? ctx.supports("commands") : true;
      const refresh = () => {
        if (!mounted || !ctx.active()) return;
        const commands = ctx.props.connected && supportsCommands()
          ? activeLease()?.state.catalog?.values.commands?.value ?? empty
          : empty;
        if (commands === registered) return;
        registered = commands;
        owner.update(commands);
      };
      ctx.mount(() => {
        mounted = true;
        let subscribed: DirectoryCatalogLease | undefined;
        let stop: (() => void) | undefined;
        const syncLease = () => {
          const lease = activeLease();
          if (lease !== subscribed) {
            stop?.();
            subscribed = lease;
            stop = lease?.subscribe(refresh);
          }
          refresh();
        };
        syncLease();
        createEffect(
          () => [activeLease(), supportsCommands()] as const,
          () => {
            syncLease();
          },
        );
        return () => {
          mounted = false;
          stop?.();
          stop = undefined;
          subscribed = undefined;
        };
      });
      return {
        requiresConnection: () =>
          ctx.props.value.mode === "normal" &&
          !!parseCommand(ctx.props.value.input),
        async ready() {
          if (
            ctx.props.value.mode !== "normal" ||
            !supportsCommands() ||
            !parseCommand(ctx.props.value.input)
          ) return;
          await activeLease()?.ready("commands");
          refresh();
        },
        source: {
          feedback: () => {
            if (!supportsCommands()) return [];
            const feedback = catalogReadFeedback(
              commandView(),
              "commands",
              ctx.fail,
            );
            return feedback ? [feedback] : [];
          },
          revision: () =>
            `${revision()}:${supportsCommands()}:${
              activeLease()?.state.catalog?.revision ?? ""
            }`,
          trigger(input, caret) {
            const token = trigger(input, caret);
            return token?.kind === "slash" ? token : undefined;
          },
          options(token, signal) {
            if (signal?.aborted || !ctx.active()) return Promise.resolve([]);
            if (supportsCommands()) {
              void commandView()?.settle().catch(ctx.fail);
            }
            refresh();
            // A registered spelling owns its token even when it cannot run.
            // No completion leaves refusal and draft custody to typed submit.
            let exact: string | undefined;
            try {
              exact = ctx.commands.resolveSlash(token.query);
            } catch {
              return Promise.resolve([]); // Typed submit reports ambiguity through the hub.
            }
            const available = ctx.commands.availableCommands().filter((cmd) =>
              exact === undefined || cmd.id === exact
            ).map((cmd) => ({
              name: ctx.commands.spelling(cmd.id),
              description: cmd.description ?? cmd.title,
              aliases: [...cmd.aliases ?? [], cmd.id],
              source: cmd.source ?? "builtin" as const,
            }));
            return Promise.resolve(commandOptions(
              available,
              exact === undefined ? token.query : "",
            ));
          },
          select(token, option) {
            const command = option.command;
            if (!command) return;
            const id = ctx.commands.resolveSlash(command.name);
            const metadata = id ? ctx.commands.metadata(id) : undefined;
            const takesArguments = metadata?.kind === "submission" ||
              (metadata?.arguments?.type !== "none" &&
                !metadata?.arguments?.optional);
            ctx.change((current) => {
              const next = editDraft(
                current,
                current.input.slice(0, token.start) +
                  (takesArguments ? `/${command.name} ` : "") +
                  current.input.slice(token.end),
              );
              return next;
            }, takesArguments ? command.name.length + 2 : 0);
            if (!takesArguments) {
              if (id) void ctx.commands.run(id).catch(ctx.fail);
            }
          },
        },
        localCommand(draft) {
          const parsed = draft.mode === "normal"
            ? parseCommand(draft.input)
            : undefined;
          if (!parsed) return;
          let id;
          try {
            id = ctx.commands.resolveSlash(parsed.command);
          } catch (error) {
            return () => {
              ctx.fail(error);
              return Promise.resolve();
            };
          }
          if (!id || ctx.commands.metadata(id)?.kind === "submission") return;
          return async () => {
            let invocation;
            try {
              invocation = ctx.commands.parse(parsed.command, parsed.arguments);
            } catch (error) {
              ctx.fail(error);
              return;
            }
            if (!invocation) return;
            const prepared = ctx.change((current) =>
              current === draft
                ? editDraft(
                  current,
                  current.input.slice(parsed.command.length + 1).replace(
                    /^\s/,
                    "",
                  ),
                )
                : current
            );
            try {
              await ctx.commands.run(invocation.id, invocation.args, {
                ...ctx.commands.context(),
                command: "prompt.submit",
              });
            } catch (error) {
              if (ctx.active()) {
                ctx.settleDraft((current) =>
                  current === prepared ? draft : current
                );
              }
              ctx.fail(error);
            }
          };
        },
        async submit(draft, parts, selection, draftSend) {
          const parsed = draft.mode === "normal"
            ? parseCommand(draft.input)
            : undefined;
          if (!parsed) return false;
          const invocation = ctx.commands.parse(
            parsed.command,
            parseCommand(parts.find((part) => part.kind === "text")!.text)!
              .arguments,
          );
          if (!invocation) return false;
          await ctx.commands.run(invocation.id, {
            ...(invocation.args as object ?? {}),
            selection,
            parts: parts.filter((
              part,
            ): part is Extract<PromptPart, { kind: "file" }> =>
              part.kind === "file"
            ),
          }, { ...ctx.commands.context(), draftSend });
          return true;
        },
      };
    },
  });
}
