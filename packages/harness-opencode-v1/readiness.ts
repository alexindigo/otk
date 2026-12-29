// SPDX-License-Identifier: LGPL-3.0-only
export const nativeReadLanes = [
  "interactive",
  "bulk",
  "control",
  "isolated",
  "background",
] as const;
export type NativeReadLane = typeof nativeReadLanes[number];

export type NativeReadPriority =
  | "user"
  | "attention"
  | "visible"
  | "background";

export type NativeReadAdmission = (
  signal: AbortSignal,
  lane: NativeReadLane,
) => Promise<() => void>;

export type WaitForNativeRead = <T>(
  readiness: Promise<T>,
  join?: boolean,
  /** Set only while permission is pending, never for an exchange or its cleanup. */
  permitLane?: NativeReadLane,
) => Promise<T>;

/** Race an admission wait against caller/generation abort. */
export function awaitSignal<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? signal.reason : error);
      },
    );
  });
}

/** Permission and deadline cleanup do not occupy an executing read slot. */
export class NativeReadiness {
  constructor(
    readonly wait: WaitForNativeRead,
    readonly admission?: NativeReadAdmission,
  ) {}

  async run<T>(
    signal: AbortSignal,
    work: () => Promise<T>,
    lane: NativeReadLane,
    admit = true,
  ): Promise<T> {
    let release: (() => void) | undefined;
    if (this.admission && admit) {
      const permission = this.admission(signal, lane);
      try {
        release = await this.wait(
          awaitSignal(permission, signal),
          undefined,
          lane,
        );
      } catch (error) {
        // A canceled continuation may already have been granted permission.
        void permission.then((value) => value(), () => {});
        throw error;
      }
    }
    let pending: Promise<T> | undefined;
    try {
      signal.throwIfAborted();
      pending = work().finally(() => release?.());
      const value = await this.wait(pending);
      signal.throwIfAborted();
      return value;
    } finally {
      if (release) {
        if (pending) {
          await this.wait(pending.then(() => undefined, () => undefined), true);
        } else release();
      }
    }
  }
}
