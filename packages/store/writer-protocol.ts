// SPDX-License-Identifier: LGPL-3.0-only
import type { StorageProblem } from "./availability.ts";

/** Only detached DTOs cross the writer boundary. */
export type WriterData =
  | undefined
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | readonly WriterData[]
  | { readonly [key: string]: WriterData };

export type WriterCommands<C> = {
  [K in keyof C]: { input: WriterData; result: WriterData };
};

export type WriterName<C> = string extends keyof C ? never : keyof C & string;

export type WriterCommand<C extends WriterCommands<C>> = {
  [K in WriterName<C>]: { readonly name: K; readonly input: C[K]["input"] };
}[WriterName<C>];

export interface WriterTiming {
  /** Work inside the worker, excluding IPC and time in the serving isolate. */
  readonly workerMs: number;
  /** SQLite COMMIT call only; absent if the command never reached COMMIT. */
  readonly commitMs?: number;
}

export interface WriterAck<T> {
  readonly value: T;
  readonly timing: WriterTiming & { readonly commitMs: number };
}

export interface WriterStart<Config extends WriterData> {
  readonly statePath: string;
  readonly busyms: number;
  readonly config: Config;
}

interface Envelope {
  readonly run: string;
  readonly sequence: number;
}

export type WriterOperation<C extends WriterCommands<C>> =
  | { readonly t: "write"; readonly command: WriterCommand<C> }
  | { readonly t: "probe" };

export type ToWriter<C extends WriterCommands<C>, Config extends WriterData> =
  & Envelope
  & (
    | { readonly t: "start"; readonly options: WriterStart<Config> }
    | WriterOperation<C>
    | { readonly t: "stop" }
  );

export interface WriterFault {
  readonly message: string;
  readonly storage?: {
    readonly problem: StorageProblem;
    readonly database: string;
    readonly operation: string;
  };
}

export type FromWriter =
  & Envelope
  & (
    | { readonly t: "ready" | "stopped" }
    | { readonly t: "committed"; readonly ack: WriterAck<WriterData> }
    | {
      readonly t: "rejected";
      readonly fault: WriterFault;
      readonly timing: WriterTiming;
    }
    | { readonly t: "fatal"; readonly fault: WriterFault }
  );
