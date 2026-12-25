// SPDX-License-Identifier: LGPL-3.0-only
import type { PublicFailure } from "./requests.ts";
import type {
  ProjectCatalogKinds,
  ProjectChunkKinds,
} from "./catalogs/project.ts";
export type { CatalogProject, CatalogRepository } from "./catalogs/project.ts";
import type { PathSemantics } from "./paths.ts";
import type {
  ConfigCatalogKinds,
  ConfigChunkKinds,
} from "./catalogs/config.ts";
export type { CatalogConfig, CatalogProvenance } from "./catalogs/config.ts";
import type { RequestMetadata } from "./request-metadata.ts";
import type { AgentCatalogKinds, AgentChunkKinds } from "./catalogs/agents.ts";
import type {
  CommandCatalogKinds,
  CommandChunkKinds,
} from "./catalogs/commands.ts";
import type { SkillCatalogKinds, SkillChunkKinds } from "./catalogs/skills.ts";
import type { ModelCatalogKinds, ModelChunkKinds } from "./catalogs/models.ts";
import type {
  ResourceCatalogKinds,
  ResourceChunkKinds,
} from "./catalogs/resources.ts";
import type { FileCatalogKinds, FileChunkKinds } from "./catalogs/files.ts";
import type {
  QuestionCatalogKinds,
  QuestionChunkKinds,
} from "./catalogs/questions.ts";
export type {
  AgentCatalogKinds,
  AgentChunkKinds,
  CatalogAgent,
} from "./catalogs/agents.ts";
export type {
  CommandCatalogKinds,
  CommandChunkKinds,
} from "./catalogs/commands.ts";
export type {
  CatalogFile,
  FileCatalogKinds,
  FileChunkKinds,
} from "./catalogs/files.ts";
export type {
  SkillCatalogKinds,
  SkillChunkKinds,
  SkillOption,
} from "./catalogs/skills.ts";
export type {
  CatalogModelItem,
  ModelCatalogKinds,
  ModelChunkKinds,
} from "./catalogs/models.ts";
export type {
  ResourceCatalogKinds,
  ResourceChunkKinds,
  ResourceTemplateOption,
} from "./catalogs/resources.ts";
export type {
  QuestionCatalogKinds,
  QuestionChunkKinds,
} from "./catalogs/questions.ts";
/** Open feature contributions. Acquisition/transport machinery knows no kind names. */
export interface DirectoryCatalogKinds
  extends
    AgentCatalogKinds,
    CommandCatalogKinds,
    SkillCatalogKinds,
    ModelCatalogKinds,
    ResourceCatalogKinds,
    FileCatalogKinds,
    QuestionCatalogKinds,
    ConfigCatalogKinds,
    ProjectCatalogKinds {}
export interface CatalogValue<T> {
  state: "digesting" | "ready" | "unavailable";
  /** Additive transfer state. Legacy readers continue to see a digesting header. */
  transferState?: "refreshing";
  revision: number;
  value?: T;
  failure?: PublicFailure;
}
export type CatalogValues = {
  [K in keyof DirectoryCatalogKinds]?: CatalogValue<DirectoryCatalogKinds[K]>;
};
export interface DirectoryCatalog {
  directory: string;
  generation: string;
  revision: number;
  paths: PathSemantics;
  values: CatalogValues;
}
/** The lease owner's instance is part of every published catalog route. */
export interface CatalogPublication extends DirectoryCatalog {
  instance: string;
}
/** Explicit acknowledgement for a retain-only files watch lease (never a catalog payload). */
export interface CatalogFilesRetainReceipt {
  retained: "files";
  directory: string;
  instance: string;
  generation: string;
  revision: number;
}
/** Routing identity of untagged catalog publications from older servers. */
export const LEGACY_CATALOG_INSTANCE = "host";
/** Subscription retains values; only an explicit per-kind intent admits acquisition. */
export type CatalogDemandIntent = "warm" | "consumer";
export interface CatalogDemand {
  kinds: (keyof DirectoryCatalogKinds)[];
  intent: CatalogDemandIntent;
}
/** The catalog revision a client's complete value of one kind belongs to. */
export interface CatalogHeld {
  generation: string;
  revision: number;
}
/** Only completely received kinds are listed; a partial transfer is not held. */
export type CatalogHeldKinds = {
  [K in keyof DirectoryCatalogKinds]?: CatalogHeld;
};
/** What the client already has, so that an answer can leave values out. */
export interface CatalogDemandKnown {
  held?: CatalogHeldKinds;
  /** The client has a watch: tell it the result, not the value. */
  streamed?: true;
}
/** How one demanded kind's read ended. */
export type CatalogDemandOutcome<K extends keyof CatalogChunkKinds> =
  /** The client's complete value is the current one. */
  | { state: "held" }
  /** The value is on the client's stream, at the answer's revision or later. */
  | { state: "ready" }
  /** The complete value, encoded by the kind's codec. */
  | { state: "value"; items: CatalogChunkKinds[K][] }
  /** The published failure; absent when the harness reported none. */
  | { state: "failed"; failure?: PublicFailure };
export type CatalogDemandOutcomes = {
  [K in keyof CatalogChunkKinds]?: CatalogDemandOutcome<K>;
};
/** A finished demand. The stream only carries what changes after it. */
export interface CatalogDemandAnswer {
  directory: string;
  instance: string;
  generation: string;
  /** Ordered with the stream's snapshot and chunk revisions. */
  revision: number;
  paths: PathSemantics;
  /** Every kind this harness offers; a demanded kind outside it has no outcome. */
  offered: (keyof DirectoryCatalogKinds)[];
  outcomes: CatalogDemandOutcomes;
}
interface CatalogLocation {
  directory: string;
  /** A captured lease target, independent of later view changes. */
  instance?: string;
  /** A pre-session picker may share a directory with the current composer. */
  placement?: true;
}
export interface CatalogRpcMethods {
  "catalogs.watch": {
    params: CatalogLocation & { files?: true };
    result: CatalogPublication | CatalogFilesRetainReceipt;
  };
  "catalogs.demand": {
    params: CatalogLocation & CatalogDemand & CatalogDemandKnown;
    /** Null from a server or harness that answers only on the stream. */
    result: CatalogDemandAnswer | null;
  };
  "catalogs.refresh": {
    params: CatalogLocation & { kinds?: (keyof DirectoryCatalogKinds)[] };
    result: null;
  };
}
export interface CatalogsCapability {
  watch(
    directory: string,
    listener: (value: DirectoryCatalog) => void,
    signal: AbortSignal,
    files?: true,
  ): Promise<DirectoryCatalog>;
  demand(
    directory: string,
    demand: CatalogDemand,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Demand, then return the catalog in which every offered kind's read has
   * ended: with a value or its published failure. Rejects when a read ended
   * without either. A port without it answers only through its watch. */
  answer?(
    directory: string,
    demand: CatalogDemand,
    signal?: AbortSignal,
  ): Promise<DirectoryCatalog>;
  refresh(
    directory: string,
    signal?: AbortSignal,
    kinds?: readonly (keyof DirectoryCatalogKinds)[],
  ): Promise<void>;
}
export interface CatalogsCapabilities {
  catalogs: CatalogsCapability;
}
export const catalogRequestMetadata: Readonly<Record<string, RequestMetadata>> =
  {
    // The directory catalog owner announces these failures, once per
    // published failure (addendum 2); the request observer stays out.
    "catalogs.watch": {
      kind: "lease",
      pending: "Preparing project choices",
      presentation: "feature-owned",
    },
    "catalogs.demand": {
      kind: "read",
      pending: "Loading project choices",
      presentation: "feature-owned",
    },
    "catalogs.refresh": {
      kind: "read",
      pending: "Refreshing project choices",
      presentation: "feature-owned",
    },
  };
/** Each selected feature contributes its own item contract and codec. */
export interface CatalogChunkKinds
  extends
    AgentChunkKinds,
    CommandChunkKinds,
    SkillChunkKinds,
    ModelChunkKinds,
    ResourceChunkKinds,
    FileChunkKinds,
    QuestionChunkKinds,
    ConfigChunkKinds,
    ProjectChunkKinds {}
export type CatalogChunk = {
  [K in keyof CatalogChunkKinds]: {
    t: "catalog.chunk";
    directory: string;
    instance: string;
    generation: string;
    revision: number;
    transfer: string;
    /** A complete last-good value, not the settled result of this generation's read. */
    state?: "refreshing";
    part: number;
    last: boolean;
    kind: K;
    items: CatalogChunkKinds[K][];
  };
}[keyof CatalogChunkKinds];
export interface CatalogCodec<
  K extends keyof DirectoryCatalogKinds & keyof CatalogChunkKinds,
> {
  chunks(
    value: DirectoryCatalogKinds[K],
    rows: number,
  ): Iterable<CatalogChunkKinds[K][]>;
  create(): {
    append(items: CatalogChunkKinds[K][]): void;
    finish(): DirectoryCatalogKinds[K];
  };
}
export type CatalogCodecs = {
  [K in keyof DirectoryCatalogKinds & keyof CatalogChunkKinds]?: CatalogCodec<
    K
  >;
};
