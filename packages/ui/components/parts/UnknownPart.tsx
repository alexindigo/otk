// SPDX-License-Identifier: LGPL-3.0-only
import { createMemo, Show } from "solid-js";
import { boundaryView } from "@otk/client";
import type { PartProps, PartRegistry } from "../../registries/renderers.ts";
import RecordBoundary from "../RecordBoundary.tsx";
import { RecordRow } from "./RecordRow.tsx";
import { unknownPartPresentation } from "./unknown-part.ts";

export function UnknownPart(props: PartProps): import("solid-js").Element {
  const view = createMemo(() =>
    boundaryView([{
      id: props.part.id,
      parts: [props.part],
      time: props.recordTime === undefined
        ? undefined
        : { created: props.recordTime },
    }], { live: false, current: false })
  );
  return (
    <Show when={view()} fallback={<RecordRow {...props} />}>
      {(value) => <RecordBoundary view={value()} prefs={props.prefs} />}
    </Show>
  );
}

export function registerUnknownPart(parts: PartRegistry): void {
  parts.fallback(UnknownPart, unknownPartPresentation);
}
