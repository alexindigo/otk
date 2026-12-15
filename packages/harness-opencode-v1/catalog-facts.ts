// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DirectoryCatalogDemandInput,
  DirectoryCatalogEntry,
  DirectoryCatalogValues,
  PublicFailureFact,
} from "@otk/contract";
import type { CatalogReadOptions } from "./catalog-executor.ts";
import type { NativeCatalogReads } from "./native-reads.ts";

type CatalogItems<K extends keyof DirectoryCatalogValues> =
  NonNullable<DirectoryCatalogValues[K]> extends DirectoryCatalogEntry<infer T>
    ? T
    : never;

export type CatalogFile = CatalogItems<"files">[number];
export type CatalogFileListing = NativeCatalogReads["catalog.files"]["result"];
type NativeCatalogKinds = {
  [K in keyof DirectoryCatalogValues]-?: K extends "files" ? CatalogFile[]
    : `catalog.${K}` extends keyof NativeCatalogReads
      ? NativeCatalogReads[`catalog.${K}`]["result"]
    : CatalogItems<K>;
};
export interface DirectoryCatalogKinds extends NativeCatalogKinds {}
type CatalogReadKind = Extract<keyof NativeCatalogReads, `catalog.${string}`>;
export interface CatalogReadPort {
  read<K extends CatalogReadKind>(
    kind: K,
    input: NativeCatalogReads[K]["input"],
    options: CatalogReadOptions,
  ): Promise<NativeCatalogReads[K]["result"]>;
  release(owner: string): void;
}

export type CatalogDemandIntent = Extract<
  DirectoryCatalogDemandInput["intent"],
  "warm" | "consumer"
>;
export interface CatalogDemand {
  kinds: (keyof DirectoryCatalogKinds)[];
  intent: CatalogDemandIntent;
}
export interface CatalogValue<T> {
  state: "digesting" | "ready" | "unavailable";
  transferState?: "refreshing";
  revision: number;
  value?: T;
  failure?: PublicFailureFact;
}
export interface DirectoryCatalog {
  directory: string;
  generation: string;
  revision: number;
  paths: { style: "posix" | "win32"; separator: "/" | "\\" };
  values: {
    [K in keyof DirectoryCatalogKinds]?: CatalogValue<DirectoryCatalogKinds[K]>;
  };
}
