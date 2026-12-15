// SPDX-License-Identifier: LGPL-3.0-only
import type { FormFieldFact, RequestFact, SessionID } from "@otk/contract";
import type { FormCondition, FormField, FormRequest } from "@otk/protocol";
import { omitUndefined } from "./capability-data.ts";

function fieldCondition(
  fact: NonNullable<FormFieldFact["when"]>[number],
): FormCondition[] {
  const { key, op, value } = fact;
  if (op === "eq") return [{ key, op: "eq", value }];
  if (op === "neq") return [{ key, op: "neq", value }];
  return [];
}

export function formField(fact: FormFieldFact): FormField {
  const { key, title, description, required, hidden } = fact;
  const visible = omitUndefined({ key, title, description });
  const base = omitUndefined({
    ...visible,
    required,
    hidden,
    when: fact.when?.flatMap(fieldCondition),
  });
  const { type, default: initial, url, options, custom } = fact;
  if (type === "external" && url !== undefined) {
    return { ...visible, type: "external", url };
  }
  if (type === "multiselect") {
    return omitUndefined({
      ...base,
      type: "multiselect",
      options: options ?? [],
      custom,
      minItems: fact.minItems,
      maxItems: fact.maxItems,
      default: Array.isArray(initial) ? initial : undefined,
    });
  }
  if (type === "number" || type === "integer") {
    return omitUndefined({
      ...base,
      type: type as "number" | "integer",
      minimum: fact.minimum,
      maximum: fact.maximum,
      default: typeof initial === "number" ? initial : undefined,
    });
  }
  if (type === "boolean") {
    return omitUndefined({
      ...base,
      type: "boolean",
      default: typeof initial === "boolean" ? initial : undefined,
    });
  }
  if (type !== "string") return { ...base, type: "string" };
  const { format, minLength, maxLength, pattern, placeholder } = fact;
  const knownFormat = format === "email" || format === "uri" ||
    format === "date" || format === "date-time";
  return omitUndefined({
    ...base,
    type: "string",
    format: knownFormat
      ? format as "email" | "uri" | "date" | "date-time"
      : undefined,
    minLength,
    maxLength,
    pattern,
    placeholder,
    options,
    custom,
    default: typeof initial === "string" ? initial : undefined,
  });
}

export function formRequest(
  fact: RequestFact,
  reportingSession?: SessionID,
  reportingDirectory?: string,
): FormRequest | undefined {
  if (fact.kind !== "form") return undefined;
  const directory = fact.directory ?? fact.owner?.directory ??
    reportingDirectory ?? "";
  const sessionID = fact.ownerSessionID ?? reportingSession;
  const owner = fact.owner?.kind === "location" ||
      reportingDirectory !== undefined && !sessionID
    ? { kind: "location" as const, directory }
    : sessionID && { kind: "session" as const, sessionID };
  if (!owner) return undefined;
  return omitUndefined({
    id: fact.id,
    directory,
    owner,
    title: fact.title ?? "",
    fields: (fact.fields ?? []).map(formField),
    fresh: fact.fresh,
    presentation: fact.presentation === "question"
      ? "question" as const
      : undefined,
    questionID: fact.questionID,
  });
}
