// SPDX-License-Identifier: LGPL-3.0-only
/** Loopback callback transport owned by the harness that runs the listener. */
export type CallbackHandle = {
  readonly port: number;
  readonly relayed: boolean;
};
export interface CallbacksCapability {
  open(input: { host: string; port: number }): CallbackHandle;
  close(handle: CallbackHandle): void;
}
export interface CallbacksCapabilities {
  callbacks: CallbacksCapability;
}
