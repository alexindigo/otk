// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CatalogModelCostTierFact,
  CatalogProvenanceFact,
  CatalogSnapshotValues,
  CommandOptionFact,
  DirectoryCatalogDemandInput,
  DirectoryCatalogEntry,
  DirectoryCatalogValues,
  ModelFact,
  PublicFailureFact,
} from "@otk/contract";
import type { QuestionRequest } from "./pending-facts.ts";

type CatalogItems<K extends keyof DirectoryCatalogValues> =
  NonNullable<DirectoryCatalogValues[K]> extends DirectoryCatalogEntry<infer T>
    ? T
    : never;

export type CatalogAgent = CatalogSnapshotValues["agents"][number];
export type AgentColor = NonNullable<CatalogAgent["color"]>;
export type AgentOption = Omit<CatalogAgent, "primary" | "mention">;
export type ModelCatalog = CatalogSnapshotValues["models"];
export type CatalogProvenance = CatalogProvenanceFact;
export type ModelCostTier = CatalogModelCostTierFact;
export type ModelRef = ModelFact & { provider: string };
export type SkillOption = CatalogItems<"skills">[number];
export type CatalogFile = CatalogItems<"files">[number];
export type CatalogConfig =
  & Omit<CatalogItems<"config">[number], "type" | "model">
  & { type: "document" | "directory"; model?: ModelRef };
export type CommandOption = Omit<CommandOptionFact, "aliases" | "source"> & {
  aliases: string[];
  source: "server" | "mcp" | "skill" | "builtin" | "unknown";
};

export type DirectoryCatalogKinds = {
  [K in keyof DirectoryCatalogValues]-?: K extends "models" ? ModelCatalog
    : K extends "agents" ? CatalogAgent[]
    : K extends "commands" ? CommandOption[]
    : K extends "config" ? CatalogConfig[]
    : K extends "questions" ? QuestionRequest[]
    : CatalogItems<K>;
};

/** Consumers may ask for kinds introduced by a newer contract. */
export function catalogKinds(
  values: readonly string[],
): (keyof DirectoryCatalogKinds)[] {
  return values.flatMap(function supported(kind) {
    switch (kind) {
      case "agents":
      case "commands":
      case "skills":
      case "models":
      case "resources":
      case "resourceTemplates":
      case "files":
      case "questions":
      case "config":
      case "project":
      case "repository":
        return [kind];
      default:
        return [];
    }
  });
}
export interface FileListing {
  items: CatalogFile[];
  physical: string;
}
export type CatalogKinds = Exclude<keyof DirectoryCatalogKinds, "questions">;
export type NativeCatalogReads = {
  [K in CatalogKinds as `catalog.${K}`]: {
    input: K extends "files" ? { directory: string; path: string }
      : { directory: string };
    result: K extends "files" ? FileListing : DirectoryCatalogKinds[K];
  };
};
export type NativeCatalogReaders = {
  [K in keyof NativeCatalogReads]: (
    input: NativeCatalogReads[K]["input"],
    signal: AbortSignal,
  ) => Promise<NativeCatalogReads[K]["result"]>;
};

export interface CatalogReadOptions {
  owner: string;
  priority: "user" | "attention" | "visible" | "background";
  signal?: AbortSignal;
  warm?: AbortSignal;
  optional?: boolean;
  catalog?: true;
  onAdmitted?(): void;
}
export interface CatalogReadPort {
  readonly reportsAdmission?: true;
  read<K extends keyof NativeCatalogReads>(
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
