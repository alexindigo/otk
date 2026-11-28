// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect, createSignal } from "solid-js";
import type { PromptRegistry } from "../../registries/prompt.ts";
import {
  commandHints,
  ownedCommand,
  useCommandPorts,
  useOperationReporter,
} from "../../keyboard/context.tsx";
import { SurfaceDisclosure } from "../../components/Disclosure.tsx";
import { terminalDockID } from "../terminal/Terminal.tsx";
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
      const hints = commandHints(useCommandPorts());
      const report = useOperationReporter();
      const [revision, refresh] = createSignal(0);
      const [pending, setPending] = createSignal(false);
      createEffect(() => action, (action) => {
        const update = () => refresh((value) => value + 1);
        update();
        return action.subscribe(update);
      });
      const disabled = () => {
        revision();
        return !action.availability().available;
      };
      return {
        action: () => ({
          key: "terminal",
          label,
          disclosure: (form, onShown) => (
            <SurfaceDisclosure
              mode="terminal"
              face="visibility"
              menu={form === "menu"}
              preservePointerFocus={form === "bar" ? ctx.focused : undefined}
              class={form === "bar"
                ? "otk-icon-button"
                : "otk-prompt-action-menu-row"}
              label={label()}
              hint={hints.tooltip(command)}
              port={{
                get expanded() {
                  return expanded();
                },
                get target() {
                  return box() ? terminalDockID(ctx.sessionID()) : undefined;
                },
                get disabled() {
                  return disabled();
                },
                get pending() {
                  return pending();
                },
                setExpanded: () => {
                  if (disabled() || pending()) return;
                  setPending(true);
                  void action.run().then((outcome) => {
                    if (outcome.kind === "shown") onShown?.();
                    else report(outcome.feedback);
                  }, report).finally(() => setPending(false));
                },
              }}
            />
          ),
        }),
      };
    },
  });
}
