// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { CatalogSnapshotValues } from "./catalogs.ts";
import type { InstanceID } from "./ids.ts";
import type { ReportPort } from "./report.ts";
import type { OpenValue } from "./values.ts";

/** Draft 9 A4. Keys are scoped to this instance. @implementedBy adapter */
export interface CatalogSnapshotKey<K extends keyof CatalogSnapshotValues> {
  directory: string;
  kind: K;
}

/** Draft 9 A4. Only complete catalog values are saved. @implementedBy adapter */
export interface CatalogSnapshotSaveInput<K extends keyof CatalogSnapshotValues>
  extends CatalogSnapshotKey<K> {
  value: CatalogSnapshotValues[K];
}

/** Draft 9 A4: OTK's last-good catalogs, independent of native read readiness.
 * @implementedBy otk
 */
export interface CatalogSnapshots {
  read<K extends keyof CatalogSnapshotValues>(
    input: CatalogSnapshotKey<K>,
  ): CatalogSnapshotValues[K] | undefined;
  save<K extends keyof CatalogSnapshotValues>(
    input: CatalogSnapshotSaveInput<K>,
  ): void;
}

/** Draft 9 A4: adapter-owned, instance-scoped records. */
export type StorageWrite =
  | { kind: "put"; key: string; value: unknown }
  | { kind: "delete"; key: string };

/** Draft 9 A4. @implementedBy adapter */
export interface StorageGetInput {
  key: string;
}

/** Draft 9 A4. @implementedBy otk */
export interface StorageGetResult {
  value?: unknown;
}

/** Draft 9 A4. @implementedBy adapter */
export interface StoragePutInput {
  key: string;
  value: unknown;
}

/** Draft 9 A4. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface StoragePutResult {}

/** Draft 9 A4. @implementedBy adapter */
export interface StorageDeleteInput {
  key: string;
}

/** Draft 9 A4. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface StorageDeleteResult {}

/** Draft 9 A4. @implementedBy adapter */
export interface StorageScanInput {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

/** Draft 9 A4. @implementedBy otk */
export interface StorageItem {
  key: string;
  value: unknown;
}

/** Draft 9 A4. @implementedBy otk */
export interface StorageScanResult {
  items: readonly StorageItem[];
  cursor?: string;
}

/** Draft 9 A4. @implementedBy adapter */
export interface StorageBatchInput {
  writes: readonly StorageWrite[];
}

/** Draft 9 A4. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface StorageBatchResult {}

/** Draft 9 A4: async records kept until purge.
 * @implementedBy otk
 */
export interface Storage {
  get(input: StorageGetInput, call: Call): Promise<StorageGetResult>;
  put(input: StoragePutInput, call: Call): Promise<StoragePutResult>;
  delete(input: StorageDeleteInput, call: Call): Promise<StorageDeleteResult>;
  scan(input: StorageScanInput, call: Call): Promise<StorageScanResult>;
  /** Apply all writes atomically. */
  batch(input: StorageBatchInput, call: Call): Promise<StorageBatchResult>;
}

/** Draft 9 A1 and A4. @implementedBy adapter */
export interface HttpRequestInput {
  url: string;
  method?: string;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array;
}

/** Draft 9 A1 and A4. @implementedBy otk */
export interface HttpRequestResult {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}

/** Draft 9 A1, A4 and G9: HTTP from OTK's process, with data-only messages.
 * @implementedBy otk
 */
export interface Http {
  request(input: HttpRequestInput, call: Call): Promise<HttpRequestResult>;
}

/** Draft 9 A4. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional input fields are optional.
export interface NowInput {}

/** Draft 9 A4. @implementedBy otk */
export interface NowResult {
  now: number;
}

/** Draft 9 A4: OTK's clock.
 * @implementedBy otk
 */
export interface Clock {
  now(input: NowInput, call: Call): NowResult;
}

/** Draft 9 A4. @implementedBy adapter */
export interface BudgetInput {
  name: string;
}

/** Draft 9 A4. @implementedBy otk */
export interface BudgetResult {
  remaining?: number;
}

/** Draft 9 A4: shared budgets.
 * @implementedBy otk
 */
export interface Policy {
  budget(input: BudgetInput, call: Call): BudgetResult;
}

/** Shared native I/O admission. @implementedBy adapter */
export interface AdmissionAcquireInput {
  lane: OpenValue<"foreground" | "background">;
}

/** A granted permit; release after the exchange settles. @implementedBy otk */
export interface AdmissionLease {
  release(): void;
}

/** OTK owns the permits shared by the adapter and its background reader. @implementedBy otk */
export interface Admission {
  acquire(input: AdmissionAcquireInput, call: Call): Promise<AdmissionLease>;
}

/** Draft 9 A4. @implementedBy adapter */
export interface LogInput {
  text: string;
}

/** Draft 9 A4 and design section 4: diagnostic logging from adapter or reader. */
export type Log = Context["log"];

/** Draft 9 A4: guaranteed core context and feature-detected facets.
 * @implementedBy otk
 */
export interface Context {
  readonly instanceID: InstanceID;
  readonly report: ReportPort;
  log(input: LogInput): void;
  readonly storage?: Storage;
  readonly dataDir?: string;
  readonly catalogSnapshots?: CatalogSnapshots;
  readonly http?: Http;
  readonly clock?: Clock;
  readonly policy?: Policy;
  readonly admission?: Admission;
}
