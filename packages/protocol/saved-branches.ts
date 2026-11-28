// SPDX-License-Identifier: LGPL-3.0-only
export const SAVED_BRANCH_CHUNK = 64 * 1024;
export const SAVED_BRANCH_LIST_PAGE = 100;
export const LEGACY_BRANCH_PREFIX = "otk.branch-history.v1/";
export function legacyBranchKey(
  value: string,
): { server: string; session: string; id: string } {
  if (!value.startsWith(LEGACY_BRANCH_PREFIX)) {
    throw new Error("Not a legacy saved branch key");
  }
  const delimiter = value.indexOf("/", LEGACY_BRANCH_PREFIX.length);
  if (delimiter === -1) throw new Error("Invalid saved branch key");
  const parts: unknown = JSON.parse(
    decodeURIComponent(value.slice(LEGACY_BRANCH_PREFIX.length, delimiter)),
  );
  if (
    !Array.isArray(parts) || parts.length !== 2 ||
    typeof parts[0] !== "string" || typeof parts[1] !== "string"
  ) throw new Error("Invalid saved branch scope");
  const server = new URL(parts[0]);
  const id = value.slice(delimiter + 1);
  if (
    server.href !== parts[0] ||
    !["http:", "https:"].includes(server.protocol) || server.username ||
    server.password || !/^[\da-f-]{36}$/.test(id)
  ) throw new Error("Invalid saved branch target");
  return { server: server.href, session: parts[1], id };
}
export type SavedBranchScope = { profile: string };
export type SavedBranchRef = SavedBranchScope & { id: string };
export type SavedBranchSummary = {
  id: string;
  session: string;
  boundary: string;
  created: number;
  records: number;
  bytes: number;
  pending: boolean;
  committedAt?: number;
};
export type SavedBranchWitness = {
  boundary: string;
  epoch: string;
  ids: string[];
  revisions: Record<string, number>;
};
export type SavedBranchChunk = { type: string; data: string; last: boolean };
export type LegacyBranchImport = SavedBranchScope & {
  legacyKey: string;
  digest: string;
};
export type LegacyBranchReceipt = {
  id: string;
  state: "staging" | "published" | "retired";
};

declare module "./capabilities.ts" {
  interface CapabilityContracts {
    savedBranches: true;
  }
}

declare module "./rpc.ts" {
  interface RpcMethods {
    "savedBranches.list": {
      params: SavedBranchScope & {
        sessionID: string;
        after?: { created: number; id: string };
      };
      result: SavedBranchSummary[];
    };
    "savedBranches.summary": {
      params: SavedBranchRef;
      result: SavedBranchSummary | null;
    };
    "savedBranches.read": {
      params: SavedBranchRef & { ordinal: number; offset: number };
      result: SavedBranchChunk | null;
    };
    "savedBranches.begin": {
      params: SavedBranchRef & {
        sessionID: string;
        boundary: string;
        created: number;
        restoredIDs?: string[];
      };
      result: null;
    };
    "savedBranches.draftChunk": {
      params: SavedBranchRef & SavedBranchChunk & {
        ordinal: number;
        offset: number;
        edit?: string;
      };
      result: null;
    };
    "savedBranches.capture": {
      params: SavedBranchRef & { sessionID: string; drafts: number };
      result: SavedBranchSummary;
    };
    "savedBranches.delete": { params: SavedBranchRef; result: null };
    "savedBranches.cancel": { params: SavedBranchRef; result: null };
    "savedBranches.settle": { params: SavedBranchRef; result: null };
    "savedBranches.importStatus": {
      params: LegacyBranchImport;
      result: LegacyBranchReceipt | null;
    };
    "savedBranches.importBegin": {
      params: LegacyBranchImport & {
        sessionID: string;
        boundary: string;
        id: string;
        created: number;
        pending: boolean;
        committedAt?: number;
      };
      result: LegacyBranchReceipt;
    };
    "savedBranches.importChunk": {
      params: LegacyBranchImport & {
        data: string;
        offset: number;
        last: boolean;
      };
      result: null;
    };
    "savedBranches.importFinish": {
      params: LegacyBranchImport;
      result: LegacyBranchReceipt;
    };
  }
}
