// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure } from "@otk/protocol";

export function selectCreateInstance(
  requested: string | undefined,
  fallback: string,
  placed: readonly string[],
  connected?: (id: string) => boolean,
): string {
  if (requested === undefined) return fallback;
  if (placed.includes(requested) && connected?.(requested)) return requested;
  throw new OperationFailure("rejected", "instance.unavailable", undefined, {
    reason: "That adapter is not available in this container right now",
  });
}

export type PlacementScope = Readonly<{
  directory: string;
  projectID?: string;
  instance?: string;
  waitFor?: Extract<
    import("@otk/protocol").DesiredExecution,
    { mode: "container" }
  >;
}>;

/** During the singleton rollout, only registered targets can change routing.
 * Unmaterialized policy does not activate a profile or select a lower scope. */
export class PlacementResolver {
  constructor(
    readonly defaultInstance = "host",
    readonly desiredInstance: (scope: PlacementScope) => string | undefined =
      () => undefined,
    readonly exists: (id: string) => boolean = (id) => id === defaultInstance,
  ) {}

  resolve(scope: PlacementScope): string {
    const desired = this.desiredInstance(scope);
    return desired !== undefined && this.exists(desired)
      ? desired
      : this.defaultInstance;
  }
}
