// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { AdapterSetting } from "@otk/protocol";
import { RequestFailure } from "./failures.ts";

export interface UnprovenAdapterInstance {
  readonly id: string;
  readonly label: string;
}

export interface AdapterUnprovenPrompt {
  readonly reason: string;
  readonly unproven: readonly UnprovenAdapterInstance[];
}

export type AdapterToggleOutcome =
  | { readonly kind: "ok" }
  | ({ readonly kind: "unproven" } & AdapterUnprovenPrompt)
  | { readonly kind: "failed" };

export function parseAdapterUnprovenFailure(
  cause: unknown,
): AdapterUnprovenPrompt | undefined {
  if (
    !(cause instanceof RequestFailure) ||
    cause.failure.code !== "adapter.unproven"
  ) return;
  const facts = cause.failure.facts;
  const reason = facts?.reason ?? "Can't confirm this adapter is idle.";
  let details: unknown;
  try {
    details = parseJson(facts?.details ?? "null");
  } catch {
    return { reason, unproven: [] };
  }
  if (
    typeof details === "object" && details !== null && "unproven" in details &&
    Array.isArray(details.unproven) &&
    details.unproven.every(function validInstance(instance: unknown) {
      return typeof instance === "object" && instance !== null &&
        "id" in instance && typeof instance.id === "string" &&
        "label" in instance && typeof instance.label === "string";
    })
  ) return { reason, unproven: details.unproven };
  return { reason, unproven: [] };
}

export function noAppliedAdapters(
  items: readonly AdapterSetting[] | undefined,
): boolean {
  return !!items && !items.some(function applied(item) {
    return item.applied;
  });
}
