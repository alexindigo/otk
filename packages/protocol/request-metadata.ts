// SPDX-License-Identifier: LGPL-3.0-only
export interface RequestMetadata {
  readonly kind: "read" | "mutation" | "lease";
  readonly pending: string;
  /** Bookkeeping is fallback feedback; feature-owned work is never projected
   * by the generic sink. Both leave the primary action's feedback intact. */
  readonly presentation?: "bookkeeping" | "feature-owned";
  /** Omit this mutation from the target's live working lamp while keeping
   * normal failure reporting intact (e.g. project metadata edits). */
  readonly suppressLamp?: true;
  /** Typed input can contain credentials and is never checkpointed in the browser. */
  readonly privatePayload?: true;
  /** Resume receipts, but never automatically resubmit this action's input. */
  readonly noAutoReplay?: true;
  /** An opted-in feature can restore its own payload and dispatch admission. */
  readonly choiceCustody?: true;
  /** A feature reconciles its own durable record before any further operation. */
  readonly reloadCustody?: "feature";
  /** Native request class this mutation settles, identified by `requestID`.
   * One connection admits one settlement per request, from any caller. */
  readonly settles?: "permission" | "input";
}
/** Feature-owned descriptions, never execution dispatch or displayable method names. */
export class RequestMetadataRegistry {
  #items = new Map<string, RequestMetadata>();
  register(method: string, metadata: RequestMetadata): void {
    if (this.#items.has(method)) throw new Error("Duplicate request metadata");
    this.#items.set(method, Object.freeze({ ...metadata }));
  }
  get(method: string): RequestMetadata | undefined {
    return this.#items.get(method);
  }
  methods(): string[] {
    return [...this.#items.keys()];
  }
}
