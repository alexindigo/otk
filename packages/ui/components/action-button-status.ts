// SPDX-License-Identifier: LGPL-3.0-only
type ActionButtonStatus = {
  menu: boolean;
  ownerStatus: boolean;
  onFeedback: boolean;
  busy: boolean;
  pendingLabel?: string;
  slot?: boolean;
};

export function showActionButtonPendingStatus(
  input: ActionButtonStatus,
): boolean {
  return !input.menu && !input.ownerStatus && !input.onFeedback &&
    input.busy && !!input.pendingLabel;
}

export function showActionButtonDescription(
  input: ActionButtonStatus & { unavailable: boolean },
): boolean {
  return !input.menu && !input.ownerStatus && !input.onFeedback &&
    (input.unavailable || showActionButtonPendingStatus(input));
}

/** Slot-owned pending feedback stays visible; only its unavailable reason is hidden. */
export function actionButtonDescriptionMode(
  input: ActionButtonStatus & { unavailable: boolean },
): "none" | "inline" | "sr-only" {
  if (input.menu || input.ownerStatus || input.onFeedback) return "none";
  if (input.slot) return input.unavailable ? "sr-only" : "none";
  return showActionButtonDescription(input) ? "inline" : "none";
}
