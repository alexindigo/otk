// SPDX-License-Identifier: LGPL-3.0-only
import type { CommandHub, ConfirmActionOptions } from "@otk/client";

export interface Confirmation extends ConfirmActionOptions {
  message: string;
  resolve(accepted: boolean): void;
}

export function confirmAction(
  commands: CommandHub,
  message: string,
  options?: ConfirmActionOptions,
): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  void commands.run("dialog.open", {
    id: "confirm-action",
    input: { message, resolve, ...options } satisfies Confirmation,
  }).catch(() => resolve(false));
  return promise;
}

export function endConfirmation(input: Confirmation): void {
  input.resolve(false);
}

export function acceptConfirmation(
  input: Confirmation,
  close: () => void,
): void {
  input.resolve(true);
  close();
}
