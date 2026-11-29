// SPDX-License-Identifier: LGPL-3.0-only
import { CommandHub, type Selection } from "@otk/client";
import { createSignal, onCleanup } from "solid-js";

/** A standalone notice scene can open its declared session, not any target. */
export function noticeSessionCommands(target: Selection): CommandHub {
  const [selection, select] = createSignal<Selection>();
  const commands = new CommandHub(() => ({
    sidecar: selection()?.sidecarId,
    session: selection()?.sessionID,
    viewing: !!selection(),
  }));
  onCleanup(commands.register<Selection>({
    id: "session.open-target",
    category: "Session",
    title: "Open session",
    arguments: {
      type: "object",
      properties: {
        sidecarId: { type: "string" },
        sessionID: { type: "string" },
      },
    },
    availability: (_context, value) =>
      value?.sidecarId !== target.sidecarId ||
        value?.sessionID !== target.sessionID
        ? { available: false, reason: "Session unavailable" }
        : selection()
        ? { available: false, reason: "Already open", hidden: true }
        : { available: true },
    run: (_context, value) => {
      globalThis.location.hash = `/${value.sidecarId}/${value.sessionID}`;
      select(value);
    },
  }));
  return commands;
}
