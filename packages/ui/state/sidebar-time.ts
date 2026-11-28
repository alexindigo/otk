// SPDX-License-Identifier: LGPL-3.0-only
import { observeTime } from "@otk/client";
import { createSignal, onSettled } from "solid-js";

export function sidebarTime(cadence: number): () => number {
  const [now, setNow] = createSignal(Date.now());
  onSettled(() => observeTime(cadence, setNow));
  return now;
}
