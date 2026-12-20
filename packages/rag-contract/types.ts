// SPDX-License-Identifier: LGPL-3.0-only
export type RagKind = "session" | "note" | "document" | "log";

export type RagErrorCode =
  | "invalid"
  | "unsupported"
  | "unavailable"
  | "busy"
  | "not-found"
  | "timeout"
  | "invalid-response";

export class RagError extends Error {
  override name = "RagError";

  constructor(readonly code: RagErrorCode, message: string) {
    super(message);
  }
}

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
  nativeSessionID?: string;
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

export interface RagStatus {
  state: "unconfigured" | "available" | "unavailable";
  label?: string;
  message?: string;
  capabilities: RagCapabilities;
}

export interface RagAdapter {
  readonly id: string;
  readonly label: string;
  status(signal?: AbortSignal): Promise<RagStatus>;
  search(input: RagSearchInput, signal?: AbortSignal): Promise<RagSearchResult>;
  read(input: RagReadInput, signal?: AbortSignal): Promise<RagDocument>;
  ask?(input: RagAskInput, signal?: AbortSignal): Promise<RagAskResult>;
}
