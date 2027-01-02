// SPDX-License-Identifier: LGPL-3.0-only
import { failureFeedback, FailurePresenter, type Feedback } from "@otk/client";
import { FailureCause } from "@otk/protocol";
import type { PanelViewState } from "../registries/shell.ts";

/** Unavailable view owners supply wording and Retry; the shared presenter owns paint. */
export function panelViewFeedback(state: PanelViewState): Feedback | undefined {
  if (!state || state === "loading") return;
  const feedback = failureFeedback(
    new FailureCause("Panel unavailable", {
      actionLabel: "Loading panel",
      reason: state.message,
    }),
    new FailurePresenter(),
  );
  return feedback &&
    { ...feedback, action: { label: "Retry", run: state.retry } };
}
