// SPDX-License-Identifier: LGPL-3.0-only
import { LAYOUT_SUPERSEDED, type Preferences } from "@otk/protocol";
import type { Frecency, Prefs, WriterPublication } from "@otk/store";
import {
  initializeLayoutEpoch,
  installAcknowledgedLayout,
  layoutSuperseded,
} from "../features/layout-commits.ts";
import type {
  ApplicationWrite,
  ApplicationWriterConfig,
} from "./durable-commands.ts";

/** Install in DurableStore.apply, after WAL visibility and before RPC settlement.
 * Both publishers must use the existing owner's listen channel. */
export function projectPreferenceAcks(
  { layoutEpoch }: Pick<ApplicationWriterConfig, "layoutEpoch">,
  prefs: Prefs<Preferences> & { publishCommitted(value: Preferences): void },
  frecency: {
    publishCommitted(
      change: ReturnType<Frecency["bumpWithChanges"]>["changes"][number],
    ): void;
  },
): (publication: WriterPublication<ApplicationWrite>) => undefined {
  initializeLayoutEpoch(prefs, layoutEpoch);
  return function applyPreferenceAck(publication) {
    switch (publication.name) {
      case "layout.patch":
      case "layout.project":
      case "layout.tree":
      case "layout.location":
      case "prefs.completeSet":
        installAcknowledgedLayout(prefs, publication.value.layoutCommits);
        prefs.publishCommitted(publication.value.value);
        break;
      case "frecency.completeBump":
        for (const change of publication.value.value.changes) {
          frecency.publishCommitted(change);
        }
        break;
    }
    return undefined;
  };
}

/** The current worker envelope preserves only the message for these rejections.
 * An unavailable writer may have committed; never normalize that into failure. */
export async function acknowledgedPreferenceValue<T>(
  completion: Promise<{ value: T }>,
  invalid: () => Error,
): Promise<T> {
  try {
    return (await completion).value;
  } catch (error) {
    if (
      error instanceof Error && error.name === "WriterRejected" &&
      error.cause === undefined
    ) {
      if (error.message === LAYOUT_SUPERSEDED) throw layoutSuperseded();
      const validation = invalid();
      if (error.message === validation.message) throw validation;
    }
    throw error;
  }
}
