// SPDX-License-Identifier: LGPL-3.0-only
import type { WriterRegistry } from "../writer-runner.ts";
import type {
  ReceiptKey,
  RequestRecord,
  Requests,
  RequestTransitionPatch,
} from "./requests.ts";

/** Detached DTOs, not write capabilities or feature effect callbacks. */
export type RequestWriteCommands = {
  "requests.window": {
    input: { now: number; durationMs: number };
    result: ReturnType<Requests["window"]>;
  };
  "requests.admit": {
    input: {
      record: Readonly<RequestRecord>;
      issuedWindow?: NonNullable<Parameters<Requests["admit"]>[2]>;
    };
    result: { inserted: boolean; record: Readonly<RequestRecord> };
  };
  "requests.transition": {
    input: {
      key: Readonly<ReceiptKey>;
      expectedSeq: number;
      patch: RequestTransitionPatch;
    };
    result: Readonly<RequestRecord>;
  };
  "requests.sweep": {
    input: { now: number; limit: number };
    result: ReturnType<Requests["sweep"]>;
  };
};

/** Use the worker's transaction for every mutation. A feature effect and its
 * completion receipt need their own composed command, not two worker calls. */
export function requestWriteRegistry(
  requests: Requests,
): WriterRegistry<RequestWriteCommands> {
  return {
    "requests.window": ({ now, durationMs }, tx) =>
      requests.window(now, durationMs, tx),
    "requests.admit": ({ record, issuedWindow }, tx) =>
      requests.admit(record, tx, issuedWindow),
    "requests.transition": ({ key, expectedSeq, patch }, tx) =>
      requests.transition(key, expectedSeq, patch, tx),
    "requests.sweep": ({ now, limit }, tx) => requests.sweep(now, limit, tx),
  };
}
