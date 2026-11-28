// SPDX-License-Identifier: LGPL-3.0-only
import { booleanPreference, type PreferenceRegistry } from "../prefs.ts";
export interface PromptPreferences {
  pasteSummary: boolean;
}
export function registerPromptPreferences(registry: PreferenceRegistry): void {
  registry.register({
    key: "pasteSummary",
    default: true,
    validate: booleanPreference,
    label: "Paste summaries",
    description: "Summarize large pasted text as an attachment in the draft.",
    display: { order: 7, control: { kind: "toggle" } },
  });
}
