// SPDX-License-Identifier: LGPL-3.0-only
import { legacyCompactionView } from "@otk/client";
import type { PartRegistry } from "../../registries/renderers.ts";
import RecordBoundary from "../RecordBoundary.tsx";
export function registerCompactionPart(parts: PartRegistry): void {
  parts.registerTyped(
    "compaction",
    (props) => (
      <RecordBoundary
        view={legacyCompactionView(props.part, props.pending)}
        prefs={props.prefs}
      />
    ),
    () => ({ frame: "transcript" }),
  );
}
