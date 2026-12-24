// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ApprovalOptionFact,
  FormAnswerFact,
  FormFieldFact,
  PermissionReplyInput,
  QuestionFact,
  RequestFact,
} from "@otk/contract";
import type { OpenCodeClient } from "@opencode/client";
import type { NativeFileDiff } from "./native-diff.ts";
import type { ActionOperation } from "./native-operation.ts";

type NativeFormField = Awaited<
  ReturnType<OpenCodeClient["form"]["list"]>
>["data"][number]["fields"][number];
type NativeNumberField = Extract<
  NativeFormField,
  { type: "number" | "integer" }
>;
export type FormField =
  | Exclude<NativeFormField, NativeNumberField>
  | (
    & Omit<NativeNumberField, "minimum" | "maximum" | "default">
    & Pick<FormFieldFact, "minimum" | "maximum">
    & { default?: number }
  );
export type FormAnswer = FormAnswerFact;

export type FormRequest =
  & Required<Pick<RequestFact, "id" | "title" | "directory">>
  & Pick<RequestFact, "fresh" | "questionID">
  & {
    instance?: string;
    presentation?: "question";
    owner:
      | { kind: "session"; sessionID: string }
      | { kind: "location"; directory: string };
    fields: FormField[];
  };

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

export interface ReplyToolSource {
  messageID: string;
  callID: string;
}

export interface PendingReplyIdentity {
  requestID: string;
  sessionID: string;
  directory: string;
  workspaceID?: string;
  tool?: ReplyToolSource;
}

export function samePendingReply(
  left: PendingReplyIdentity,
  right: PendingReplyIdentity,
): boolean {
  return left.requestID === right.requestID &&
    left.sessionID === right.sessionID && left.directory === right.directory &&
    left.workspaceID === right.workspaceID &&
    left.tool?.callID === right.tool?.callID &&
    left.tool?.messageID === right.tool?.messageID;
}

export interface QuestionRequest {
  id: string;
  sessionID: string;
  toolSource?: ReplyToolSource;
  fresh?: boolean;
  questions: QuestionFact[];
}

export interface FormsCapability {
  list(
    filter?: { sessionID?: string; directory?: string },
    signal?: AbortSignal,
  ): Promise<FormRequest[]>;
  reply(
    id: string,
    answer: FormAnswer,
    operation?: ActionOperation,
  ): Promise<void>;
  cancel(
    id: string,
    message?: string,
    operation?: ActionOperation,
  ): Promise<void>;
  watch(listener: () => void): () => void;
}

export type ReplyToolOutcome = "completed" | "error";

export interface PendingReplyPort<T = true> {
  identify(requestID: string): PendingReplyIdentity | undefined;
  current(
    identity: PendingReplyIdentity,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  terminal(
    identity: PendingReplyIdentity,
    signal?: AbortSignal,
  ): Promise<ReplyToolOutcome | undefined>;
}

export interface PermissionsCapability {
  pendingReply?: PendingReplyPort<PermissionRequest> & {
    observed(identity: PendingReplyIdentity): PermissionRequest | undefined;
  };
  currentPermissions?(
    id: string,
    signal?: AbortSignal,
  ): Promise<PermissionRequest[]>;
  listPermissions(
    id: string,
    signal?: AbortSignal,
    retained?: boolean,
  ): Promise<PermissionRequest[]>;
  replyPermission(
    input: Pick<PermissionReplyInput, "requestID" | "optionId"> & {
      sessionID?: string;
      message?: string;
    },
    operation?: ActionOperation,
    verifySettlement?: boolean,
  ): Promise<void>;
}

export interface QuestionsCapability {
  pendingReply?: PendingReplyPort<true>;
  currentQuestion?(
    id: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  listQuestions(id: string, signal?: AbortSignal): Promise<QuestionRequest[]>;
  answerQuestion(
    id: string,
    answers?: string[][],
    operation?: ActionOperation,
  ): Promise<void>;
}

export type PendingObservation =
  | { op: "permission.upsert"; request: PermissionRequest; fresh?: boolean }
  | { op: "permission.remove"; requestID: string; sessionID: string }
  | { op: "question.upsert"; request: QuestionRequest; fresh?: boolean }
  | { op: "question.remove"; requestID: string; sessionID: string }
  | { op: "form.upsert"; request: FormRequest }
  | { op: "form.remove"; requestID: string };
