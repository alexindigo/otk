// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CatalogSnapshotValues,
  DirectoryCatalogValues,
} from "@otk/contract";
import type { NativeCatalogListing } from "./catalog-files.ts";
import type { NativeCommand } from "./command-vocabulary.ts";
import type { DigestImages } from "./digest-images.ts";
import type { SessionIdentity } from "./directory.ts";
import type { HistoryAttachment, HistoryReads } from "./history.ts";
import type { ImageAttachmentInput } from "./image-reads.ts";
import type { messageOutput } from "./message-clock.ts";
import type { PermissionRequest, QuestionRequest } from "./pending-facts.ts";
import type { CatalogProject, CatalogRepository } from "./project-facts.ts";
import type { SessionListInput, SessionListResult } from "./session-lists.ts";
import type { NativeSessionMetadata } from "./session-metadata.ts";

type NativeCatalogResults = {
  "activity.status": Pick<NativeSessionMetadata, "id" | "status" | "retry">[];
  "activity.permissions": PermissionRequest[];
  "catalog.agents": CatalogSnapshotValues["agents"];
  "catalog.commands": NativeCommand[];
  "catalog.files": NativeCatalogListing;
  "catalog.models": CatalogSnapshotValues["models"];
  "catalog.project": CatalogProject[];
  "catalog.questions": QuestionRequest[];
  "catalog.repository": CatalogRepository[];
  "catalog.resources": NonNullable<
    NonNullable<DirectoryCatalogValues["resources"]>["value"]
  >;
  "catalog.skills": NonNullable<
    NonNullable<DirectoryCatalogValues["skills"]>["value"]
  >;
};
export type NativeCatalogReads = {
  [K in keyof NativeCatalogResults]: {
    input: K extends "catalog.files" ? { directory: string; path: string }
      : { directory: string };
    result: NativeCatalogResults[K];
  };
};
export type NativeCatalogReaders = {
  [K in keyof NativeCatalogReads]: (
    input: NativeCatalogReads[K]["input"],
    signal: AbortSignal,
  ) => Promise<NativeCatalogReads[K]["result"]>;
};

export interface ServingReads extends NativeCatalogReads, HistoryReads {
  "sessions.list": { input: SessionListInput; result: SessionListResult };
  "message.clock": {
    input: { sessionID: string; messageID: string };
    result: ReturnType<typeof messageOutput>;
  };
}

interface DigestReads extends Omit<ServingReads, "message.clock"> {
  "identity.batch": { input: { ids: string[] }; result: SessionIdentity[] };
  "images.list": {
    input: Parameters<DigestImages["page"]>[0];
    result: ReturnType<DigestImages["page"]>;
  };
  "images.attachment": {
    input: ImageAttachmentInput;
    result: HistoryAttachment[];
  };
}

export type ServingReaders = {
  [K in keyof ServingReads]: (
    input: ServingReads[K]["input"],
    signal: AbortSignal,
  ) => Promise<ServingReads[K]["result"]>;
};

export type DigestReaders = {
  [K in keyof DigestReads]: (
    input: DigestReads[K]["input"],
    signal: AbortSignal,
  ) => Promise<DigestReads[K]["result"]>;
};
