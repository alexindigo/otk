// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { InstanceID } from "./ids.ts";

/** Draft 9 A7: opaque until the report members are defined in step 1.
 * @implementedBy otk
 */
// deno-lint-ignore no-empty-interface -- step 1 adds the report members.
export interface ReportPort {}

/** Draft 9 A4: opaque until catalog snapshot members are defined.
 * @implementedBy otk
 */
// deno-lint-ignore no-empty-interface -- the catalog snapshot port has no members yet.
export interface CatalogSnapshots {}

/** Draft 9 A4: adapter-owned, instance-scoped records. */
export type StorageWrite =
  | { kind: "put"; key: string; value: unknown }
  | { kind: "delete"; key: string };

/** Draft 9 A4: async records kept until purge.
 * @implementedBy otk
 */
export interface Storage {
  get(input: { key: string }, call: Call): Promise<{ value?: unknown }>;
  put(
    input: { key: string; value: unknown },
    call: Call,
  ): Promise<Record<string, never>>;
  delete(input: { key: string }, call: Call): Promise<Record<string, never>>;
  scan(
    input: { prefix?: string; cursor?: string; limit?: number },
    call: Call,
  ): Promise<
    { items: readonly { key: string; value: unknown }[]; cursor?: string }
  >;
  /** Apply all writes atomically. */
  batch(
    input: { writes: readonly StorageWrite[] },
    call: Call,
  ): Promise<Record<string, never>>;
}

/** Draft 9 A1, A4 and G9: HTTP from OTK's process, with data-only messages.
 * @implementedBy otk
 */
export interface Http {
  request(
    input: {
      url: string;
      method?: string;
      headers?: Readonly<Record<string, string>>;
      body?: Uint8Array;
    },
    call: Call,
  ): Promise<
    {
      status: number;
      headers: Readonly<Record<string, string>>;
      body: Uint8Array;
    }
  >;
}

/** Draft 9 A4: OTK's clock.
 * @implementedBy otk
 */
export interface Clock {
  now(input: Record<string, never>, call: Call): { now: number };
}

/** Draft 9 A4: shared budgets.
 * @implementedBy otk
 */
export interface Policy {
  budget(input: { name: string }, call: Call): { remaining?: number };
}

/** Draft 9 A4: guaranteed core context and feature-detected facets.
 * @implementedBy otk
 */
export interface Context {
  readonly instanceID: InstanceID;
  readonly report: ReportPort;
  log(input: { text: string }): void;
  readonly storage?: Storage;
  readonly dataDir?: string;
  readonly catalogSnapshots?: CatalogSnapshots;
  readonly http?: Http;
  readonly clock?: Clock;
  readonly policy?: Policy;
}
