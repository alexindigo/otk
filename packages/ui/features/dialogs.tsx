// SPDX-License-Identifier: LGPL-3.0-only
import Palette from "../components/Palette.tsx";
import KeysHelp from "../components/KeysHelp.tsx";
import ThemePicker from "../components/ThemePicker.tsx";
import ActionButton from "../components/ActionButton.tsx";
import "./dialogs.css" with { type: "text" };
import { DisplayPreferences } from "../components/DisplayMenu.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import { useShellPorts } from "../shell/context.tsx";
import type { DialogRegistry } from "../registries/shell.ts";
import type { CommandHub } from "@otk/client";
import { dialogAction } from "../components/surface/dialog-action.ts";

interface Confirmation {
  message: string;
  title?: string;
  action?: string;
  destructive?: boolean;
  resolve(accepted: boolean): void;
}

export function confirmAction(
  commands: CommandHub,
  message: string,
  options?: Pick<Confirmation, "title" | "action" | "destructive">,
): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  void commands.run("dialog.open", {
    id: "confirm-action",
    input: { message, resolve, ...options } satisfies Confirmation,
  }).catch(() => resolve(false));
  return promise;
}

export function registerCommandDialogs(dialogs: DialogRegistry): void {
  dialogs.register<Confirmation>({
    id: "confirm-action",
    title: (input) => input.title ?? "Confirm action",
    ended: (input) => input.resolve(false),
    component: ({ input }) => <p>{input.message}</p>,
    actions: ({ input, close, initialFocus }) => (
      <>
        <ActionButton
          class="otk-pill"
          tooltip="Confirmation - close without taking the requested action."
          action={dialogAction(close)}
          autofocus={input.destructive}
          ref={input.destructive ? initialFocus : undefined}
        >
          Cancel
        </ActionButton>
        <ActionButton
          class="otk-pill"
          appearance={input.destructive ? "danger-primary" : "primary"}
          tooltip="Confirmation - take the action described here."
          action={dialogAction(() => {
            input.resolve(true);
            close();
          })}
        >
          {input.action ?? "Continue"}
        </ActionButton>
      </>
    ),
  });
  dialogs.register({
    id: "display",
    title: "Display preferences",
    component: () => {
      const shell = useShellPorts(), { commands } = useCommandPorts();
      return (
        <DisplayPreferences
          prefs={shell.toggles.state.prefs}
          ready={shell.toggles.state.ready}
          onSet={(key, value) => commands.run("prefs.set", { key, value })}
        />
      );
    },
  });
  dialogs.register({
    id: "palette",
    title: "Commands",
    component: (props) => {
      const shell = useShellPorts();
      return (
        <Palette
          catalog={shell.visibleCommands}
          report={shell.reportFailure}
          onClose={props.close}
          initialFocus={props.initialFocus}
        />
      );
    },
  });
  dialogs.register({
    id: "keys",
    title: "Keyboard shortcuts",
    commandId: "help.keys",
    component: (props) => {
      const shell = useShellPorts(), { keyboard } = useCommandPorts();
      return (
        <KeysHelp
          keymap={keyboard!.keymap}
          ready={shell.toggles.state.ready}
          pending={shell.toggles.pending("keymap")}
          onSave={(value) => shell.toggles.save("keymap", value)}
          onClose={props.requestDismiss}
          guard={props.guard}
        />
      );
    },
  });
  dialogs.register({
    id: "theme",
    title: "Theme",
    commandId: "theme.picker",
    component: (props) => {
      const shell = useShellPorts();
      return (
        <ThemePicker
          theme={shell.theme}
          ready={shell.toggles.state.ready}
          pending={shell.toggles.pending("theme")}
          systemLightTheme={shell.toggles.state.prefs.systemLightTheme}
          onSystemLightSave={(value) =>
            shell.toggles.save("systemLightTheme", value)}
          onSave={(value) => shell.toggles.save("theme", value)}
          onClose={props.close}
          onDismiss={props.requestDismiss}
          guard={props.guard}
        />
      );
    },
  });
}
