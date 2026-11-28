// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ClientSidecars,
  createSidecars as clientSidecars,
  type SidecarsOptions,
} from "@otk/client";
import type { ServerFrame } from "@otk/protocol";
import { onCleanup } from "solid-js";
import { createAfterPaint } from "../components/viewport.ts";
import { solidState } from "./binding.ts";
export function createSidecars(
  onFrame: (id: string, frame: ServerFrame) => boolean | void,
  options: SidecarsOptions = {},
): ClientSidecars {
  const paint = createAfterPaint();
  onCleanup(paint.stop);
  return clientSidecars(onFrame, {
    ...options,
    connection: {
      ...options.connection,
      afterRender: paint.afterPaint,
    },
  }, solidState);
}
