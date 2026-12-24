// SPDX-License-Identifier: LGPL-3.0-only
import type { CoreHookName, HookCapabilityEntry } from "@otk/adapter";
import { parseJsonRecord } from "@otk/json";
import { type Row, rows, text } from "./rpc.ts";

const unsupported = { mode: "unsupported", decisions: [] } as const;
/** The peer reports these for the turns that OTK sent it. */
const observed = {
  mode: "observe",
  decisions: [],
  scope: "otk-outbound",
} as const;

/**
 * What ACP gives a client. Sessions have no end, and the peer says nothing of
 * its subagents, compactions and model requests.
 */
export const hookManifest: Readonly<
  Record<CoreHookName, HookCapabilityEntry>
> = {
  "session.start": observed,
  "session.end": unsupported,
  "prompt.before": unsupported,
  "tool.before": observed,
  "tool.after": observed,
  "approval.before": {
    mode: "intercept",
    decisions: ["allow", "deny", "ask"],
    scope: "permission-gated",
  },
  "subagent.start": unsupported,
  "subagent.stop": unsupported,
  "turn.stop": observed,
  "context.compact": unsupported,
  "model.before": unsupported,
};

function optionIDs(params: Row, kind: string): readonly string[] {
  return rows(params.options).flatMap((option) => {
    const optionID = text(option.optionId);
    return option.kind === kind && optionID ? [optionID] : [];
  });
}

/** The option that allows this call only; two of them would differ in more. */
export function allowOnceOption(params: Row): string | undefined {
  const [option, ...others] = optionIDs(params, "allow_once");
  return others.length ? undefined : option;
}

/** Refuses this call only; ACP cancels it when there is no option for that. */
export function denyOutcome(params: Row): Row {
  const [optionId] = optionIDs(params, "reject_once");
  return optionId
    ? { outcome: "selected", optionId }
    : { outcome: "cancelled" };
}

/**
 * Antigravity asks its questions to the user as permission requests too; there
 * the options are answers.
 */
export function isQuestion(params: Row): boolean {
  return text(parseJsonRecord(params.toolCall).toolCallId)?.startsWith(
    "interaction_",
  ) ?? false;
}
