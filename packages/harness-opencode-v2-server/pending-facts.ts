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

export interface QuestionRequest {
  id: string;
  sessionID: string;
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

export interface PermissionsCapability {
  listPermissions(
    id: string,
    signal?: AbortSignal,
  ): Promise<PermissionRequest[]>;
  replyPermission(
    input: Pick<PermissionReplyInput, "requestID" | "optionId"> & {
      sessionID?: string;
      message?: string;
    },
    operation?: ActionOperation,
  ): Promise<void>;
}

export interface QuestionsCapability {
  listQuestions(id: string, signal?: AbortSignal): Promise<QuestionRequest[]>;
  answerQuestion(
    id: string,
    answers?: string[][],
    operation?: ActionOperation,
  ): Promise<void>;
}

export type PendingObservation =
  | { op: "permission.upsert"; request: PermissionRequest }
  | { op: "permission.remove"; requestID: string; sessionID: string }
  | { op: "question.upsert"; request: QuestionRequest }
  | { op: "question.remove"; requestID: string; sessionID: string }
  | { op: "form.upsert"; request: FormRequest }
  | { op: "form.remove"; requestID: string };
