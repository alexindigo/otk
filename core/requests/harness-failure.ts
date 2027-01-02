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
  readonly harnessIDs: readonly string[];
  constructor(harnessID: string | readonly string[]) {
    const harnessIDs = typeof harnessID === "string" ? [harnessID] : harnessID;
    super(
      harnessIDs[0],
      new OperationFailure("unavailable", "instance.unavailable", undefined),
    );
    this.harnessIDs = harnessIDs;
  }
}

/** An unavailable durable owner is not a missing session. */
export function unavailableSessionOwner(
  owner: string,
  instance: Pick<InstanceRuntime, "nativeUnavailable"> | undefined,
  sessionID?: string,
): OperationFailure {
  return instance?.nativeUnavailable() ??
    new OperationFailure(
      "rejected",
      "instance.unavailable",
      new Error(
        sessionID
          ? `Session ${sessionID} belongs to unavailable instance ${owner}`
          : `Instance ${owner} is not available`,
      ),
      { reason: "The harness instance owning this session is not available." },
    );
}

/** Read admission waits for a connected owner, not merely a live publication. */
export function requireInstanceReadable(
  instance: Pick<
    InstanceRuntime,
    "descriptor" | "readable" | "nativeUnavailable"
  >,
  _sessionID?: string,
): void {
  if (instance.readable) return;
  const terminal = instance.nativeUnavailable();
  if (terminal) throw terminal;
  throw new NativeReadinessPending(instance.descriptor.id);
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
