// SPDX-License-Identifier: LGPL-3.0-only
import type { CommandHub } from "./commands.ts";
import {
  type PreferenceKey,
  type PreferenceRegistry,
  type Preferences,
  preferences,
  preferenceToggleValue,
} from "@otk/protocol";
export function registerPreferenceCommands(commands: CommandHub, actions: {
  ready(): boolean;
  prefs(): Preferences;
  set(
    key: PreferenceKey,
    value: Preferences[PreferenceKey],
  ): void | Promise<void>;
}, registry: PreferenceRegistry = preferences): () => void {
  const releases = [commands.register({
    id: "prefs.set",
    title: "Set preference",
    category: "Display",
    arguments: {
      type: "object",
      properties: { key: { type: "string" }, value: { type: "unknown" } },
    },
    enabled: actions.ready,
    run: (
      _ctx,
      input: { key: PreferenceKey; value: Preferences[PreferenceKey] },
    ) => actions.set(input.key, input.value),
  })];
  for (const definition of registry.display()) {
    const { key, label, display } = definition, control = display!.control;
    const action = control.kind === "toggle" || control.options.length === 2
      ? "toggle"
      : "cycle";
    releases.push(
      commands.register({
        id: `prefs.${action}.${key}`,
        title: `${
          action === "toggle" ? "Toggle" : "Cycle"
        } ${label.toLowerCase()}`,
        description: definition.description,
        category: "Display",
        enabled: actions.ready,
        run: () => {
          const current = actions.prefs()[key];
          return actions.set(
            key,
            control.kind === "toggle"
              ? preferenceToggleValue(
                control,
                current !== preferenceToggleValue(control, true),
              )
              : control.options[
                (control.options.findIndex((option) =>
                  option.value === current
                ) +
                  1) % control.options.length
              ].value,
          );
        },
      }),
    );
  }
  return () => releases.forEach((release) => release());
}
