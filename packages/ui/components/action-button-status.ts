// SPDX-License-Identifier: LGPL-3.0-only
type ActionButtonStatus = {
  menu: boolean;
  ownerStatus: boolean;
  onFeedback: boolean;
  busy: boolean;
  pendingLabel?: string;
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
