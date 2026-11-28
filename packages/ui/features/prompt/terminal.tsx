// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptRegistry } from "../../registries/prompt.ts";
import { ownedCommand } from "../../keyboard/context.tsx";
import { TerminalIcon } from "../../components/ChromeIcons.tsx";
import { useShellPorts } from "../../shell/context.tsx";
import { sessionTerminalTarget } from "../../terminal/connections.ts";

export function registerTerminalPrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "terminal",
    create(ctx) {
      const shell = useShellPorts();
      const box = () => sessionTerminalTarget(ctx, shell)?.box;
      const command = "prompt.terminal";
      ownedCommand(ctx, {
        id: command,
        title: "Toggle terminal",
        description: "Session terminal - show or hide the terminal dock.",
        category: "Prompt",
        context: { kind: "composer", order: 31 },
        enabled: () => !ctx.props.suspended && !!box(),
        run: () => box()?.toggle(),
      });
      const expanded = () => (box()?.mode ?? "closed") !== "closed";
      const label = () => expanded() ? "Hide terminal" : "Open terminal";
      const action = ctx.commands.control(command, undefined, {
        target: { label: "Terminal" },
        shown: () => true, // The box owner synchronously accepts the toggle.
        unshown: "The terminal box did not change.",
        recovery: "Try toggling the terminal box again",
      });
      return {
        action: () => ({
          key: "terminal",
          label,
          icon: () => <TerminalIcon />,
          control: action,
          expanded,
          preservePointerFocus: ctx.focused,
        }),
      };
    },
  });
}
