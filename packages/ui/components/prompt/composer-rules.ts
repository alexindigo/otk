// SPDX-License-Identifier: LGPL-3.0-only
export function stopHelp(
  armed: boolean,
  confirmation: string,
  command?: string,
  key?: string,
): string {
  return armed
    ? confirmation
    : [command, key && `Press ${key} twice to interrupt.`].filter(Boolean).join(
      " ",
    );
}

export function submitControlHelp(
  armed: boolean,
  confirmation: string,
  help?: string,
  stopKey?: string,
  commandProgress?: string,
): string {
  return [stopHelp(armed, confirmation, help, stopKey), commandProgress]
    .filter(Boolean).join(" ");
}
