// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "./request-metadata.ts";

export type DatabaseStorageUsage =
  | {
    state: "available";
    databaseBytes: number;
    walBytes: number;
    reusableBytes?: number;
  }
  | { state: "unsupported" | "unavailable" };
export interface InstanceStorageUsage {
  instanceID: string;
  digest: DatabaseStorageUsage;
  reader?: DatabaseStorageUsage;
}
export interface StorageUsage {
  sampledAt: number;
  userData: DatabaseStorageUsage;
  instances: readonly InstanceStorageUsage[];
}
export interface StorageUsageRpcMethods {
  "storage.usage": { params: Record<string, never>; result: StorageUsage };
}
export const storageUsageRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "storage.usage": {
    kind: "read",
    pending: "Checking storage usage",
    presentation: "feature-owned",
  },
};
