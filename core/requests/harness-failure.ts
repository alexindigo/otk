// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure } from "@otk/protocol";

/** Internal routing evidence. The wire failure retains the adapter's facts. */
export class RoutedHarnessFailure extends OperationFailure {
  constructor(readonly harnessID: string, cause: OperationFailure) {
    super(cause.outcome, cause.code, cause);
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
