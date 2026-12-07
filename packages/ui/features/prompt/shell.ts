// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptChoices, PromptRegistry } from "../../registries/prompt.ts";
import type { ComposerInput, PromptPart } from "@otk/protocol";
import { ownedCommand } from "../../keyboard/context.tsx";
/** The shell command a shell-mode draft stands for. */
export function shellComposerInput(
  parts: readonly PromptPart[],
  selection: Pick<PromptChoices, "agent" | "model">,
): Extract<ComposerInput, { kind: "shell" }> {
  return {
    kind: "shell",
    command: parts.flatMap((part) => part.kind === "text" ? [part.text] : [])
      .join("\n"),
    agent: selection.agent,
    model: selection.model,
  };
}

export function registerShellPrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "shell",
    ports: [
      "commands",
      "keyboard",
      "own",
      "props",
      "change",
      "focused",
      "send",
      "supports",
      "selection",
      "fail",
    ],
    create: (ctx) => {
      const enter = ownedCommand(ctx, {
        id: "prompt.shell.enter",
        title: "Enter shell mode",
        category: "Prompt",
        enabled: () => !ctx.props.suspended,
        run: () => {
          ctx.change((current) => ({ ...current, mode: "shell" }));
        },
      });
      const exit = ownedCommand(ctx, {
        id: "prompt.shell.exit",
        title: "Exit shell mode",
        category: "Prompt",
        enabled: () => !ctx.props.suspended,
        run: () => {
          ctx.change((current) => ({ ...current, mode: "normal" }));
        },
      });
      ctx.own(
        ctx.keyboard.layer(
          "prompt.shell.exit",
          () => ctx.props.value.mode === "shell" && ctx.focused(),
          5,
        ),
      );
      return {
        async submit(draft, parts, selection, capture) {
          if (draft.mode !== "shell") return false;
          await ctx.send(
            shellComposerInput(parts, selection),
            "composer",
            capture,
          );
          return true;
        },
        enabled: () =>
          ctx.props.value.mode === "shell" ? ctx.supports("shell") : undefined,
        label: () => ctx.props.value.mode === "shell" ? "Shell" : "Prompt",
        placeholder: () =>
          ctx.props.value.mode === "shell"
            ? "Run a shell command..."
            : "Ask for a change, @ to add files, / for commands",
        key(event) {
          const { start, end } = ctx.selection();
          if (
            event.key === "!" && !event.isComposing &&
            ctx.props.value.mode === "normal" &&
            ctx.supports("shell") && start === 0 && end === 0
          ) {
            event.preventDefault();
            event.stopPropagation();
            void enter().catch(ctx.fail);
            return true;
          }
          if (
            ctx.props.value.mode === "shell" &&
            (event.key === "Escape" ||
              (event.key === "Backspace" && start === 0 && end === 0))
          ) {
            event.preventDefault();
            event.stopPropagation();
            void exit().catch(ctx.fail);
            return true;
          }
          return false;
        },
      };
    },
  });
}
