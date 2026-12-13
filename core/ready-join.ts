// SPDX-License-Identifier: LGPL-3.0-only

/** Publish a readiness edge only after the work joined to its cut settles.
 * Without joined work it publishes synchronously. A superseded edge never
 * publishes; failed joined work does not withhold readiness. */
export function publishAfterJoin(
  joined: Promise<void> | undefined,
  current: () => boolean,
  publish: () => void,
): Promise<void> | undefined {
  if (!joined) {
    if (current()) publish();
    return;
  }
  return joined.catch(() => {}).then(() => {
    if (current()) publish();
  });
}
