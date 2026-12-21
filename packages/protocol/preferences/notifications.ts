// SPDX-License-Identifier: LGPL-3.0-only
import { booleanPreference, type PreferenceRegistry } from "../prefs.ts";
export interface NotificationPreferences {
  "notify.toast": boolean;
  "notify.os": boolean;
  "notify.sound": boolean;
  "notify.badge": boolean;
}
export function registerNotificationPreferences(
  registry: PreferenceRegistry,
): void {
  registry.register({
    key: "notify.toast",
    default: true,
    validate: booleanPreference,
    label: "In-page messages",
    description: "Show notifications in OTK's on-screen stack.",
    settings: { group: "notifications", order: 0, control: { kind: "toggle" } },
  });
  registry.register({
    key: "notify.os",
    default: false,
    validate: booleanPreference,
    label: "Browser notifications",
    description: "Allow notifications outside the OTK tab.",
    settings: { group: "notifications", order: 1, control: { kind: "toggle" } },
  });
  registry.register({
    key: "notify.sound",
    default: false,
    validate: booleanPreference,
    label: "Sound",
    description: "Play a sound when a notification needs your attention.",
    settings: { group: "notifications", order: 2, control: { kind: "toggle" } },
  });
  registry.register({
    key: "notify.badge",
    default: true,
    validate: booleanPreference,
    label: "Favicon attention badge",
    description: "Mark the browser tab icon when OTK needs your attention.",
    settings: { group: "notifications", order: 3, control: { kind: "toggle" } },
  });
}
