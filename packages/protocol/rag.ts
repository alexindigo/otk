// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "./request-metadata.ts";

export type RagKind = "session" | "note" | "document" | "log";

export interface RagScope {
  projectID: string;
}

export interface RagCapabilities {
  sessions: boolean;
  notes: boolean;
  documents: boolean;
  logs: boolean;
  projectScope: boolean;
  ask: boolean;
}

export interface RagStatus {
  state: "unconfigured" | "available" | "unavailable";
  label?: string;
  message?: string;
  capabilities: RagCapabilities;
}

export interface RagSearchInput {
  query: string;
  kinds?: readonly RagKind[];
  scope?: RagScope;
  cursor?: string;
  limit?: number;
}

export interface RagHit {
  id: string;
  ref: string;
  kind: RagKind;
  title: string;
  snippet: string;
  sourceLabel?: string;
  location?: string;
  timestamp?: string;
  passageCount?: number;
  session?: { sessionID: string };
}

export interface RagIssue {
  source: string;
  message: string;
}

export interface RagSearchResult {
  hits: readonly RagHit[];
  nextCursor?: string;
  total?: number;
  issues: readonly RagIssue[];
}

export interface RagReadInput {
  ref: string;
  cursor?: string;
}

export interface RagBlock {
  text: string;
  label?: string;
  matched?: boolean;
}

export interface RagDocument {
  title: string;
  kind: RagKind;
  location?: string;
  blocks: readonly RagBlock[];
  previousCursor?: string;
  nextCursor?: string;
  page?: number;
  pages?: number;
}

export interface RagAskInput {
  question: string;
  kinds?: readonly RagKind[];
  scope?: RagScope;
}

export interface RagCitation {
  id: number;
  hit: RagHit;
}

export interface RagAskResult {
  answer: string;
  found: boolean;
  citations: readonly RagCitation[];
  warnings: readonly string[];
  model?: string;
}

export interface RagRpcMethods {
  "rag.status": { params: Record<string, never>; result: RagStatus };
  "rag.search": { params: RagSearchInput; result: RagSearchResult };
  "rag.read": { params: RagReadInput; result: RagDocument };
  "rag.ask": { params: RagAskInput; result: RagAskResult };
}

export const ragRequestMetadata = {
  "rag.status": {
    kind: "read",
    presentation: "feature-owned",
    privatePayload: true,
    pending: "Checking knowledge search",
  },
  "rag.search": {
    kind: "read",
    presentation: "feature-owned",
    privatePayload: true,
    pending: "Searching sessions and knowledge",
  },
  "rag.read": {
    kind: "read",
    presentation: "feature-owned",
    privatePayload: true,
    pending: "Reading passage",
  },
  "rag.ask": {
    kind: "read",
    presentation: "feature-owned",
    privatePayload: true,
    pending: "Writing an answer",
  },
} satisfies Record<keyof RagRpcMethods, RequestMetadata>;
