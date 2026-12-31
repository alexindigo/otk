// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityLamp } from "@otk/protocol";
import { selection } from "./selection.ts";

/** Fixed navigation control: selection and supervision borrow the same state as
 * the task strip, without admitting a synthetic task into its scroll region. */
export function sessionMapControl(input: {
  active: boolean;
  discovered?: EntityLamp;
  onOpen(): unknown;
}) {
  return {
    attributes: {
      ...selection({
        class: "otk-icon-button otk-session-map-button",
        selected: input.active,
        kind: "pressed",
      }),
      "aria-label": "Session map",
    },
    tooltip:
      "Session map - view opened tasks, sessions, and discovered sessions.",
    lamp: input.discovered?.state !== "none" || input.discovered?.working
      ? input.discovered
      : undefined,
    open: input.onOpen,
  };
}
