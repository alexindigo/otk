// SPDX-License-Identifier: LGPL-3.0-only
import type { TranscriptGapState } from "@otk/client";
import type { Element } from "solid-js";
import { GapIcon } from "./ChromeIcons.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import RecordRow from "./RecordRow.tsx";
import { transcriptGapIntrinsic } from "./transcript-status.ts";
import { TreeNode } from "./Tree.tsx";
import "./TranscriptGap.css" with { type: "text" };

const defaultLabels = {
  idle: "Earlier messages not loaded",
  loading: "Loading earlier messages...",
  failed: "Earlier messages not loaded",
} as const;

export default function TranscriptGap(props: {
  gap: () => Pick<TranscriptGapState, "state" | "retry">;
  onLoad(): void;
  labels?: Partial<Record<TranscriptGapState["state"], string>>;
  retryTitle?: string;
  /** Opt in to intrinsic action width so a single Retry stays visible on narrow screens. */
  intrinsic?: boolean;
}): Element {
  const state = () => props.gap().state;
  const failed = () => state() === "failed";
  const loading = () => state() === "loading";
  const label = () => props.labels?.[state()] ?? defaultLabels[state()];
  const intrinsic = () => transcriptGapIntrinsic(props);
  return (
    <div
      class={["otk-transcript-gap", { "is-wrapping": intrinsic() === true }]}
      role="status"
      aria-busy={loading() ? "true" : "false"}
    >
      <TreeNode
        class="otk-transcript-gap-row"
        node={() => <GapIcon />}
        header={() => (
          <RecordRow
            intrinsic={intrinsic()}
            keepActions={intrinsic()}
            actions={loading() || failed() && !props.gap().retry ? [] : [{
              key: "bridge",
              label: failed() ? "Retry" : "Load",
              title: failed()
                ? props.retryTitle ?? "Retry loading earlier messages"
                : "Load earlier messages",
              run: props.gap().retry ?? props.onLoad,
            }]}
          >
            <ChromeMeta
              class={intrinsic() ? "otk-transcript-gap-label" : undefined}
              truncate={!intrinsic()}
              title={label()}
            >
              {label()}
            </ChromeMeta>
            <span class="otk-transcript-gap-rule" aria-hidden="true" />
          </RecordRow>
        )}
      />
    </div>
  );
}
