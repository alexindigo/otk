// SPDX-License-Identifier: LGPL-3.0-only
import { canonicalRequest, type ReceiptData } from "@otk/protocol";
import type { RequestRecord, StoreWrite } from "@otk/store";

export function encodeReceiptFields(
  receipt: ReceiptData,
): Pick<RequestRecord, "receipt_kind" | "receipt_json"> {
  const encoded: { kind: string; value: unknown } = receipt;
  return {
    receipt_kind: encoded.kind,
    receipt_json: canonicalRequest(encoded.value),
  };
}

/** Pure transaction composition. All functions execute within the owner;
 * only the named command's detached input and result cross isolates. */
export function completeLocalTransaction<T>(
  tx: StoreWrite,
  effect: (tx: StoreWrite) => T,
  encode: (value: T) => ReceiptData,
  verify: (receipt: ReceiptData, value: T) => ReceiptData | undefined,
  complete: (
    patch: Pick<RequestRecord, "state" | "receipt_kind" | "receipt_json">,
    tx: StoreWrite,
  ) => RequestRecord,
): { record: RequestRecord; value: T } {
  const value = effect(tx);
  const receipt = encode(value);
  if (canonicalRequest(receipt) !== canonicalRequest(verify(receipt, value))) {
    throw new Error("Receipt encoder mismatch");
  }
  const record = complete({
    state: "succeeded",
    ...encodeReceiptFields(receipt),
  }, tx);
  return { record, value };
}
