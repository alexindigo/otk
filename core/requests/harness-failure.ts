// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure } from "@otk/protocol";
import type { InstanceRuntime } from "../instances.ts";

/** Internal routing evidence. The wire failure retains the adapter's facts. */
export class RoutedHarnessFailure extends OperationFailure {
  constructor(readonly harnessID: string, cause: OperationFailure) {
    super(cause.outcome, cause.code, cause);
  }
}

/** The core gate declined dispatch. No adapter effect was attempted. */
export class NativeReadinessPending extends RoutedHarnessFailure {
  constructor(harnessID: string) {
    super(
      harnessID,
      new OperationFailure("unavailable", "instance.unavailable", undefined),
    );
  }
}

export function rethrowHarnessFailure(
  cause: unknown,
  harnessID?: string,
): never {
  if (
    harnessID !== undefined && cause instanceof OperationFailure &&
    !(cause instanceof RoutedHarnessFailure) && cause.outcome !== "rejected"
  ) throw new RoutedHarnessFailure(harnessID, cause);
  throw cause;
}

/** A native connection handoff can retire an attempt, not its caller's read. */
export function captureReadConnection(owner: InstanceRuntime) {
  const connected = owner.connectionState === "connected";
  const generation = owner.providerGeneration;
  return function handoff(): boolean {
    return !connected || owner.providerGeneration !== generation;
  };
}

export function readHarnessFailure(
  cause: unknown,
  signal: AbortSignal,
  handoff: (() => boolean) | undefined,
): unknown {
  if (
    !signal.aborted && cause instanceof DOMException &&
    cause.name === "AbortError" && handoff?.()
  ) {
    return new OperationFailure("unavailable", "native.unavailable", cause);
  }
  return cause;
}

export async function withHarnessFailure<T>(
  harnessID: string | undefined,
  run: () => T | Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    rethrowHarnessFailure(cause, harnessID);
  }
}
