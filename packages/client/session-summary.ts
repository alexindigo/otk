// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Derived,
  IndexEntry,
  Message,
  ModelCatalog,
  ReportedTokens,
  UsageSummary,
} from "@otk/protocol";
import { usageCost } from "./usage.ts";
import { exactCount, formatAssistantModelLabel } from "./format.ts";
import { derivedValue } from "@otk/protocol";
import type { CatalogState } from "./catalog-resource.ts";
export function reportedTokens(
  tokens: ReportedTokens | undefined,
): number | undefined {
  if (!tokens) return;
  const values = [
    tokens.input,
    tokens.output,
    tokens.reasoning,
    tokens.cache.read,
    tokens.cache.write,
  ];
  if (values.some((value) => value === null)) return;
  return (values as number[]).reduce((sum, value) => sum + value, 0);
}
export function sessionSummary(
  entry: IndexEntry | undefined,
  message?: Message,
): UsageSummary | undefined {
  return derivedValue(sessionResult(entry, message));
}
export function sessionResult(
  entry: IndexEntry | undefined,
  message?: Message,
): Derived<UsageSummary> | undefined {
  const unavailable = entry?.digest.state === "unavailable"
    ? ({ state: "unavailable" } as const)
    : undefined;
  return message
    ? message.role === "assistant"
      ? entry?.digest.turns[message.replyTo ?? message.id] ?? unavailable
      : undefined
    : entry?.digest.total ?? unavailable;
}
export function summaryMeter(
  entry: IndexEntry | undefined,
  catalog?: CatalogState<ModelCatalog>,
):
  & { tokens?: number }
  & (
    | { phase: "known"; limit: number; fraction?: number }
    | { phase: "pending" | "unknown"; limit?: undefined; fraction?: undefined }
  ) {
  const last = derivedValue(entry?.digest.last),
    tokens = reportedTokens(last?.context);
  const model = last?.model;
  const matched = model && catalog?.value?.providers
    .find((provider) => provider.id === model.provider)?.models
    .find((item) => item.id === model.model);
  const limit = matched?.contextLimit;
  if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
    return {
      tokens,
      phase: "known",
      limit,
      fraction: tokens === undefined ? undefined : Math.min(1, tokens / limit),
    };
  }
  return {
    tokens,
    phase: model && !matched &&
        (catalog?.tag === "first-loading" || catalog?.tag === "refreshing")
      ? "pending"
      : "unknown",
  };
}
export function digestLabel(entry: IndexEntry | undefined): string {
  const result = sessionResult(entry);
  return !result || result.state === "pending"
    ? "Pending"
    : "Usage unavailable";
}
export function digestProgress(
  entries: readonly IndexEntry[],
): { busy: boolean; announcement: string } {
  const busy = entries.some((entry) => entry.digest.state === "digesting");
  return {
    busy,
    announcement: entries.length && !busy ? "Session summaries updated." : "",
  };
}
export function deletedFacts(
  entry: IndexEntry,
  showCost: boolean,
  date: (time: number) => string,
): { label: string; value: string; description?: string }[] {
  const total = derivedValue(entry.digest.total),
    last = derivedValue(entry.digest.last);
  const modelLabel = formatAssistantModelLabel(last?.model);
  return [
    { label: "Project", value: entry.directory },
    { label: "Created", value: date(entry.timeCreated) },
    { label: "Last activity", value: date(entry.timeUpdated) },
    {
      label: "Messages",
      value: entry.digest.messageCount == null
        ? "Not yet digested"
        : exactCount(entry.digest.messageCount),
    },
    ...(last?.agent ? [{ label: "Last agent", value: last.agent }] : []),
    ...(modelLabel
      ? [{
        label: "Last model",
        value: modelLabel,
      }]
      : []),
    ...(total
      ? [
        { label: "Model calls", value: exactCount(total.calls) },
        ...Object.entries({
          "New input": total.tokens.input,
          Output: total.tokens.output,
          Reasoning: total.tokens.reasoning,
          "Cache read": total.tokens.cache.read,
          "Cache write": total.tokens.cache.write,
        }).map(([label, value]) => ({
          label,
          value: value === null ? "Unavailable" : exactCount(value),
        })),
      ]
      : [{ label: "Reported usage", value: "Unavailable" }]),
    ...(showCost
      ? [{
        label: "Reported cost",
        value: total?.cost == null ? "Unavailable" : usageCost(total.cost),
        description: total?.cost == null
          ? undefined
          : `Exact cost: ${usageCost(total.cost, "exact")}`,
      }]
      : []),
    { label: "Session ID", value: entry.id },
  ];
}
