// SPDX-License-Identifier: LGPL-3.0-only
import type { PluginControlView } from "@otk/client";

export interface SessionPluginControl extends PluginControlView {
  available: boolean;
  onChoose(on: boolean): void;
}
export function inlinePluginControls(
  controls: readonly SessionPluginControl[],
): readonly SessionPluginControl[] {
  return controls.filter((item) =>
    item.visible && item.declaration.slot === "composer.settings" &&
    item.declaration.after === "owner"
  ).slice(0, 2);
}
export function pluginControlPresentation(
  control: PluginControlView,
  formatTime: (at: number) => string,
): { selected: boolean; tooltip: string; degraded: boolean } {
  const selected = control.requested ?? control.on;
  const degraded = control.status !== "ready";
  return {
    selected,
    degraded,
    tooltip: [
      `${control.declaration.label} - ${
        selected ? "on" : "off"
      }. Click to turn ${selected ? "off" : "on"}.`,
      control.requested !== undefined ? "Saving this choice." : undefined,
      degraded
        ? `Plugin ${
          control.status === "starting"
            ? "starting or restarting"
            : control.status
        }; saved setting is ${
          control.on ? "on" : "off"
        }. Automation is unavailable until it is ready.`
        : undefined,
      control.lastPingAt === undefined
        ? undefined
        : `Last ping: ${formatTime(control.lastPingAt)}.`,
    ].filter(Boolean).join(" "),
  };
}
