// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionAgentFact, SessionModelsResult } from "./adapter.ts";
import type { Call } from "./call.ts";
import type { CommandOptionFact } from "./capabilities.ts";
import type { PublicFailureFact } from "./failure.ts";
import type { ModelFact, RequestFact, WorkspaceFact } from "./facts.ts";
import type { OpenValue } from "./values.ts";

/** Draft 9 A6 row 9. Unknown kinds are not offered by older hosts. */
export type DirectoryCatalogKind = OpenValue<
  | "agents"
  | "commands"
  | "skills"
  | "models"
  | "resources"
  | "resourceTemplates"
  | "files"
  | "questions"
  | "config"
  | "project"
  | "repository"
>;

/** Draft 9 A6 row 9. No version counters cross the adapter boundary. @implementedBy adapter */
export interface DirectoryCatalogEntry<Value> {
  state: OpenValue<"ready" | "refreshing" | "unavailable" | "unsupported">;
  value?: Value;
  failure?: PublicFailureFact;
}

/** Draft 9 A6 row 9. @implementedBy adapter */
export interface DirectoryAgentFact extends SessionAgentFact {
  primary: boolean;
  mention: boolean;
  variant?: string;
}

/** Public source of catalog metadata; no native config bodies or credentials. @implementedBy adapter */
export interface CatalogProvenanceFact {
  source: "native" | "configuration";
  path?: string;
  order?: number;
}

/** USD per million tokens; zero is a known free rate, absence is unknown. @implementedBy adapter */
export interface CatalogModelCostFact {
  input: number;
  output: number;
  cache: { read: number; write: number };
}

/** @implementedBy adapter */
export interface CatalogModelCostTierFact extends CatalogModelCostFact {
  tier?: { type: "context"; size: number };
}

/** A model within a provider group in a complete last-good catalog. @implementedBy adapter */
export interface CatalogSnapshotModelFact {
  id: string;
  name: string;
  variants: string[];
  status: "alpha" | "beta" | "active" | "deprecated";
  free: boolean | null;
  contextLimit?: number;
  cost?: CatalogModelCostFact;
  costs?: CatalogModelCostTierFact[];
  provenance?: CatalogProvenanceFact[];
  releaseDate?: string;
}

/** Provider facts also describe providers with no current model offers. @implementedBy adapter */
export interface CatalogProviderFact {
  id: string;
  name: string;
  provenance?: CatalogProvenanceFact[];
  availability?: "automatic" | "enabled" | "disabled";
}

/** Draft 9 A4: portable last-good values, without readiness or revisions. @implementedBy adapter */
export interface CatalogSnapshotValues {
  agents: {
    id?: string;
    name: string;
    description?: string;
    color?: `#${string}` | "accent" | "secondary";
    model?: { provider: string; model: string };
    variant?: string;
    primary: boolean;
    mention: boolean;
  }[];
  models: {
    providers: (CatalogProviderFact & { models: CatalogSnapshotModelFact[] })[];
    defaultState: "configured" | "applied" | "unknown";
    default?: { provider: string; model: string };
    defaultVariant?: string;
    provenance?: CatalogProvenanceFact[];
  };
}

/** Draft 9 A6 row 9. @implementedBy adapter */
export interface DirectoryCatalogValues {
  agents?: DirectoryCatalogEntry<DirectoryAgentFact[]>;
  commands?: DirectoryCatalogEntry<CommandOptionFact[]>;
  skills?: DirectoryCatalogEntry<
    { id?: string; path?: string; name: string; description?: string }[]
  >;
  models?: DirectoryCatalogEntry<SessionModelsResult>;
  resources?: DirectoryCatalogEntry<
    {
      name: string;
      description?: string;
      mime: string;
      uri: string;
      server: string;
    }[]
  >;
  resourceTemplates?: DirectoryCatalogEntry<
    {
      name: string;
      description?: string;
      mime?: string;
      uriTemplate: string;
      server: string;
    }[]
  >;
  files?: DirectoryCatalogEntry<
    { path: string; directory: boolean; canonicalPath: string }[]
  >;
  questions?: DirectoryCatalogEntry<RequestFact[]>;
  config?: DirectoryCatalogEntry<
    {
      type: OpenValue<"document" | "directory">;
      path?: string;
      order: number;
      model?: ModelFact;
      variant?: string;
      defaultAgent?: string;
    }[]
  >;
  project?: DirectoryCatalogEntry<
    {
      id: string;
      name?: string;
      icon?: string;
      color?: string;
      repository?: string;
      root?: string;
      machine?: string;
    }[]
  >;
  repository?: DirectoryCatalogEntry<{ branch?: string; changes?: string }[]>;
}

/** Draft 9 A6 row 9. `status.changed` invalidates a watched result. @implementedBy otk */
export interface DirectoryCatalogWatchInput {
  workspace: WorkspaceFact;
  files?: true;
}
/** Draft 9 A6 row 9. @implementedBy adapter */
export interface DirectoryCatalogWatchResult {
  paths: { style: OpenValue<"posix" | "win32"> };
  values: DirectoryCatalogValues;
}

/** Draft 9 A6 row 9. Unknown intents do not start work. @implementedBy otk */
export interface DirectoryCatalogDemandInput {
  workspace: WorkspaceFact;
  intent: OpenValue<"warm" | "consumer">;
  kinds: readonly DirectoryCatalogKind[];
}
/** Draft 9 A6 row 9. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface DirectoryCatalogDemandResult {}

/** Draft 9 A6 row 9. @implementedBy otk */
export interface DirectoryCatalogRefreshInput {
  workspace: WorkspaceFact;
  kinds?: readonly DirectoryCatalogKind[];
}
/** Draft 9 A6 row 9. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface DirectoryCatalogRefreshResult {}

/** Draft 9 A6 row 9; legacy `catalogs.watch`, `catalogs.demand`, `catalogs.refresh`. @implementedBy adapter */
export interface DirectoryCatalogCapability {
  watch?(
    input: DirectoryCatalogWatchInput,
    call: Call,
  ): Promise<DirectoryCatalogWatchResult>;
  demand?(
    input: DirectoryCatalogDemandInput,
    call: Call,
  ): Promise<DirectoryCatalogDemandResult>;
  refresh?(
    input: DirectoryCatalogRefreshInput,
    call: Call,
  ): Promise<DirectoryCatalogRefreshResult>;
}
