// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ApprovalOptionFact,
  QuestionFact,
  RequestFact,
} from "@otk/contract";
import type { NativeFileDiff } from "./native-diff.ts";

type Detail = NonNullable<RequestFact["detail"]>;
type PermissionDetail =
  | Exclude<Detail, { kind: "edit" }>
  | { kind: "edit"; files: NativeFileDiff[] };

export type PermissionRequest =
  & Required<
    Pick<RequestFact, "id" | "title" | "patterns" | "alwaysPatterns" | "time">
  >
  & Pick<RequestFact, "toolCall">
  & {
    sessionID: string;
    kind: string;
    options: readonly ApprovalOptionFact[];
    detail: PermissionDetail;
  };

export interface QuestionRequest {
  id: string;
  sessionID: string;
  questions: QuestionFact[];
}

export type SessionLookup = (id: string) => { parentID?: string } | undefined;

/** Pending native requests may be owned by a descendant session. */
export function belongsToSession(
  id: string,
  rootID: string,
  lookup: SessionLookup,
): boolean {
  if (id === rootID) return true;
  const seen = new Set([id]);
  let parent = lookup(id)?.parentID;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    parent = lookup(parent)?.parentID;
  }
  return seen.has(rootID);
}
