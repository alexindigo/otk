// SPDX-License-Identifier: LGPL-3.0-only
import { booleanPreference, type PreferenceRegistry } from "../prefs.ts";
export interface PromptPreferences {
  pasteSummary: boolean;
  composerTab: "switch-agent" | "move-focus";
}
export function registerPromptPreferences(registry: PreferenceRegistry): void {
  registry.register({
    key: "composerTab",
    default: "switch-agent",
    validate: (value): value is PromptPreferences["composerTab"] =>
      value === "switch-agent" || value === "move-focus",
    label: "Tab in the text box",
    description:
      "Choose whether Tab and Shift+Tab switch agents or move keyboard focus. You can always switch agents with the agent picker.",
    settings: {
      group: "composer",
      order: 1,
      control: {
        kind: "select",
        options: [
          { value: "switch-agent", label: "Switch agent" },
          { value: "move-focus", label: "Move focus" },
        ],
      },
    },
  });
  registry.register({
    key: "pasteSummary",
    default: true,
    validate: booleanPreference,
    label: "Paste summaries",
    description: "Summarize large pasted text as an attachment in the draft.",
    display: { order: 7, control: { kind: "toggle" } },
  });
}
