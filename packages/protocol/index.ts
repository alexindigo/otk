// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionErrorState } from "./errors.ts";
import type { DigestDelta, SessionDigest, Tombstone } from "./digest.ts";
export interface SessionMetadata {
  id: string;
  /** Opaque V1 native create correlation; never task membership. */
  taskCreateMarker?: string;
  /** Stable, sidecar-local instance ID. Omission is legacy singleton metadata. */
  owner?: string;
  ownerKind?: import("./programs.ts").ExecutionOwnerKind;
  ownerSource?: string;
  parentID?: string;
  directory: string;
  projectID: string;
  /** Recorded native checkout boundary, independent of current path availability. */
  checkoutRoot?: string;
  /** Application-owned family/task/visibility projection, independent of leases. */
  hierarchy?: import("./session-hierarchy.ts").SessionHierarchyNode;
  hierarchyRevision?: number;
  title: string;
  /** The native session's agent (V2 Session.Info.agent, V1 session.agent); absent when the native recorded none. */
  agent?: string;
  timeCreated: number;
  timeUpdated: number;
  archived: boolean;
  activity?: import("./supervision.ts").SupervisionEvidence;
  status: "idle" | "busy" | "retry";
  /** Missing retains the standalone harness's authoritative metadata contract. */
  activityAuthority?: "current" | "stale" | "unknown";
  retry?: { attempt: number; message: string; next: number };
  attention: {
    permissions: number;
    questions: number;
    childPermissions: number;
    childQuestions: number;
    error?: string;
    errorState?: SessionErrorState;
  };
}
export interface IndexEntry extends SessionMetadata {
  digest: SessionDigest;
  deleted?: Tombstone;
}
/** Activity/topology metadata, without a digest or retained turn history. */
export type IndexMetadata = Omit<IndexEntry, "digest">;
export interface DigestIndexDelta extends DigestDelta {
  id: string;
  revision: number;
}
export type IndexOp =
  | { op: "upsert"; entry: IndexEntry }
  | {
    op: "remove";
    id: string;
  }
  | { op: "evict"; id: string }
  | ({ op: "digest" } & DigestIndexDelta);
