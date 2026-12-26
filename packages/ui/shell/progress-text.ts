// SPDX-License-Identifier: LGPL-3.0-only

export function shellProgressText(
  sessionSelected: boolean,
  loadStatus: string,
  digestProgress: () => string,
): string {
  return loadStatus || (sessionSelected ? "" : digestProgress());
}
