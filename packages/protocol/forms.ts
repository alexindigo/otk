// SPDX-License-Identifier: LGPL-3.0-only
/** Pending input belongs to a real session or to a loaded location, never a fake session. */
export type FormOwner = { kind: "session"; sessionID: string } | {
  kind: "location";
  directory: string;
};
export type FormValue = string | number | boolean | string[];
export type FormAnswer = Record<string, FormValue>;
export interface FormOption {
  value: string;
  label: string;
  description?: string;
}
export interface FormCondition {
  key: string;
  op: "eq" | "neq";
  value: string | number | boolean;
}
interface FormFieldBase {
  key: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: FormCondition[];
}
export type FormField =
  | (FormFieldBase & {
    type: "string";
    format?: "email" | "uri" | "date" | "date-time";
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    placeholder?: string;
    default?: string;
    options?: FormOption[];
    custom?: boolean;
  })
  | (FormFieldBase & {
    type: "number" | "integer";
    minimum?: number;
    maximum?: number;
    default?: number;
  })
  | (FormFieldBase & { type: "boolean"; default?: boolean })
  | (FormFieldBase & {
    type: "multiselect";
    options: FormOption[];
    minItems?: number;
    maxItems?: number;
    custom?: boolean;
    default?: string[];
  })
  | {
    key: string;
    type: "external";
    url: string;
    title?: string;
    description?: string;
  };
export interface FormRequest {
  id: string;
  /** The adapter instance serving this request, including location-only forms. */
  instance?: string;
  /** False retains the payload without current user-attention authority.
   * Omission preserves producers with an authoritative pending list. */
  fresh?: boolean;
  /** Stable renderer ownership for a form also projected through the question port. */
  presentation?: "question";
  /** Handle of the deliberate compatibility projection, when different from id. */
  questionID?: string;
  owner: FormOwner;
  directory: string;
  title: string;
  fields: FormField[];
}
export interface FormsRpcMethods {
  "form.list": {
    params: { sessionID?: string; directory?: string };
    result: FormRequest[];
  };
  "form.reply": {
    params: { requestID: string; answer: FormAnswer };
    result: import("./pending-reply.ts").PendingReplyResult;
  };
  "form.cancel": {
    params: { requestID: string; message?: string };
    result: import("./pending-reply.ts").PendingReplyResult;
  };
}
/** Wire values remain typed; no answer coercion is performed at transport boundaries. */
export function formAnswer(value: unknown): FormAnswer {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected keyed form answers");
  }
  const result: FormAnswer = Object.create(null);
  for (const [key, v] of Object.entries(value)) {
    if (
      !(typeof v === "string" || typeof v === "boolean" ||
        typeof v === "number" && Number.isFinite(v) ||
        Array.isArray(v) && v.every((x) => typeof x === "string"))
    ) throw new TypeError("Invalid form answer value");
    result[key] = v;
  }
  return result;
}

/** Decide whether an incoming forms.pending frame is newer than or equal to the last applied revision. */
export function shouldApplyFormsPendingRevision(
  lastRevision: number | undefined,
  incomingRevision: number | undefined,
): boolean {
  if (incomingRevision === undefined || lastRevision === undefined) {
    return true;
  }
  return incomingRevision >= lastRevision;
}
