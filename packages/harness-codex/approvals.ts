// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ApprovalOptionFact,
  RequestFact,
  ToolCallFact,
} from "@otk/contract";
import { shownCommand } from "./items.ts";
import { CodexError } from "./rpc.ts";
import {
  expectObject,
  expectText,
  finite,
  list,
  object,
  type ObjectValue,
  text,
} from "./values.ts";

/** An option a person can pick and the native answer it stands for. */
export type Choice = ApprovalOptionFact & { result: unknown };
export type Approval = {
  request: Omit<RequestFact, "id" | "kind" | "options">;
  choices: Choice[];
};

/** OTK answers a sole `allow_once` by itself when the user turned that on. A
 * grant only a person may give, or one that reaches further, has its own kind. */
const personOnly = "codex.accept-once";
const sessionWide = "codex.accept-session";

function accept(human: boolean): Omit<Choice, "result"> {
  return {
    id: "accept",
    label: "Allow once",
    kind: human ? personOnly : "allow_once",
  };
}

function quoted(words: unknown): string {
  return list(words).map((word) => text(word) ?? "?").join(" ");
}

/** One native command decision. Unknown ones cannot be described, so they are
 * left out rather than offered under a guessed name. */
export function commandChoice(
  decision: unknown,
  index: number,
  human: boolean,
): Choice | undefined {
  const result = { decision };
  switch (decision) {
    case "accept":
      return { ...accept(human), result };
    case "acceptForSession":
      return {
        id: decision,
        label: "Allow for this session",
        kind: sessionWide,
        result,
      };
    case "decline":
      return { id: decision, label: "Decline", kind: "reject_once", result };
    case "cancel":
      return {
        id: decision,
        label: "Decline and stop",
        kind: "reject_once",
        result,
      };
  }
  const value = object(decision);
  const rule = object(value?.acceptWithExecpolicyAmendment);
  if (rule) {
    return {
      id: `rule:${index}`,
      label: `Always allow: ${quoted(rule.execpolicy_amendment)}`,
      kind: "allow_always",
      result,
    };
  }
  const network = object(
    object(value?.applyNetworkPolicyAmendment)?.network_policy_amendment,
  );
  const host = text(network?.host);
  if (host && (network?.action === "allow" || network?.action === "deny")) {
    const allow = network.action === "allow";
    return {
      id: `network:${index}`,
      label: `Always ${allow ? "allow" : "deny"} ${host}`,
      kind: allow ? "allow_always" : "reject_always",
      result,
    };
  }
}

/** What a permission profile asks for, in words. Nothing is left out. */
export function permissionNeeds(value: unknown): string[] {
  const profile = object(value);
  if (!profile) return [];
  const { network, fileSystem, ...other } = profile;
  const needs: string[] = [];
  if (object(network)?.enabled) needs.push("network access");
  const files = object(fileSystem);
  if (files) {
    const entries = list(files.entries);
    for (const entry of entries) {
      const row = object(entry), path = object(row?.path);
      needs.push(
        `${text(row?.access) ?? "access"} ${
          text(path?.path) ?? text(path?.pattern) ?? JSON.stringify(path?.value)
        }`,
      );
    }
    // The older lists repeat the entries.
    if (!entries.length) {
      for (const access of ["read", "write"] as const) {
        for (const path of list(files[access])) {
          needs.push(`${access} ${text(path)}`);
        }
      }
    }
  }
  for (const [name, extra] of Object.entries(other)) {
    if (extra != null) needs.push(`${name} ${JSON.stringify(extra)}`);
  }
  return needs;
}

function titled(action: string, reason: unknown, needs: string[] = []) {
  const why = text(reason)?.trim();
  return action + (needs.length ? ` with ${needs.join(", ")}` : "") +
    (why ? `: ${why}` : "");
}

export function commandApproval(
  value: unknown,
  tracked?: ToolCallFact,
): Approval {
  const params = expectObject(value);
  const kind = params.kind ?? "command";
  // A kind this adapter does not know may be one that needs a person.
  const human = kind !== "command" && kind !== "writeStdin";
  const host = text(object(params.networkApprovalContext)?.host);
  const native = text(params.command);
  const command = native === undefined
    ? tracked?.command
    : shownCommand(native);
  const cwd = text(params.cwd) ?? tracked?.cwd;
  const offered = Array.isArray(params.availableDecisions)
    ? params.availableDecisions
    : ["accept", "decline", "cancel"];
  const choices = offered
    // Codex takes no lasting answer to a question only a person may answer.
    .filter((decision) =>
      !human || ["accept", "decline", "cancel"].includes(decision as string)
    )
    .flatMap((decision, index) => commandChoice(decision, index, human) ?? []);
  const action = host
    ? `Connect to ${host}`
    : kind === "writeStdin"
    ? "Type into a running command"
    : "Run a command";
  const title = titled(
    action,
    params.reason,
    permissionNeeds(params.additionalPermissions),
  );
  return {
    request: {
      permissionKind: host ? "network" : "command",
      title,
      detail: command === undefined
        ? { kind: "generic", summary: title }
        : { kind: "bash", command, ...(cwd && { cwd }) },
      patterns: host ? [host] : command === undefined ? [] : [command],
      alwaysPatterns: offered.flatMap((decision) => {
        const rule = object(object(decision)?.acceptWithExecpolicyAmendment);
        return rule ? [`${quoted(rule.execpolicy_amendment)} *`] : [];
      }),
      toolCall: expectText(params.itemId),
      time: finite(params.startedAtMs),
    },
    choices,
  };
}

export function fileApproval(
  value: unknown,
  tracked?: ToolCallFact,
): Approval {
  const params = expectObject(value);
  const root = text(params.grantRoot);
  const title = titled(
    root ? `Change files under ${root}` : "Change files",
    params.reason,
  );
  const files = tracked?.files ?? [];
  return {
    request: {
      permissionKind: "edit",
      title,
      detail: files.length
        ? { kind: "edit", files }
        : { kind: "generic", summary: title },
      patterns: root
        ? [root]
        : files.flatMap((file) => file.path === undefined ? [] : [file.path]),
      alwaysPatterns: [],
      toolCall: expectText(params.itemId),
      time: finite(params.startedAtMs),
    },
    choices: ["accept", "acceptForSession", "decline", "cancel"].flatMap(
      (decision, index) => commandChoice(decision, index, false) ?? [],
    ),
  };
}

/** All requested permissions or none: OTK has no way to edit a profile. */
export function permissionsApproval(value: unknown): Approval {
  const params = expectObject(value);
  const needs = permissionNeeds(params.permissions);
  // `null` members of the request are not valid in the grant.
  const permissions = Object.fromEntries(
    Object.entries(expectObject(params.permissions)).filter(([, part]) =>
      part != null
    ),
  );
  return {
    request: {
      permissionKind: "permissions",
      title: titled("Grant more permissions", params.reason),
      detail: {
        kind: "generic",
        summary: needs.join("\n") || "No permission was named",
      },
      patterns: needs,
      alwaysPatterns: [],
      toolCall: expectText(params.itemId),
      time: finite(params.startedAtMs),
    },
    choices: [
      {
        id: "turn",
        label: "Allow for this turn",
        kind: "allow_once",
        result: { permissions, scope: "turn" },
      },
      {
        id: "session",
        label: "Allow for this session",
        kind: sessionWide,
        result: { permissions, scope: "session" },
      },
      {
        id: "decline",
        label: "Decline",
        kind: "reject_once",
        result: { permissions: {}, scope: "turn" },
      },
    ],
  };
}

function elicitationAnswer(action: string, persist?: string) {
  return { action, content: null, _meta: persist ? { persist } : null };
}

/** A tool server asks something. Yes or no can be answered here; a form, a
 * link or a device check is shown, and can only be declined. */
export function elicitationApproval(value: unknown): Approval {
  const params = expectObject(value);
  const meta = object(params._meta);
  const server = expectText(params.serverName);
  const fields = object(object(params.requestedSchema)?.properties);
  const plain = params.mode === "form" && !!fields &&
    !Object.keys(fields).length && meta?.codex_requires_user_input !== true;
  const tool = meta?.codex_approval_kind === "mcp_tool_call";
  const persist = Array.isArray(meta?.persist) ? meta.persist : [meta?.persist];
  const choices: Choice[] = [];
  if (plain) {
    // Only a tool approval is an approval; another question needs a person.
    const human = !tool || meta?.codex_sensitive_action === true;
    choices.push({
      ...accept(human),
      result: elicitationAnswer("accept"),
    });
    if (tool && persist.includes("session")) {
      choices.push({
        id: "session",
        label: "Allow for this session",
        kind: sessionWide,
        result: elicitationAnswer("accept", "session"),
      });
    }
    if (tool && persist.includes("always")) {
      choices.push({
        id: "always",
        label: "Always allow this tool",
        kind: "allow_always",
        result: elicitationAnswer("accept", "always"),
      });
    }
  }
  const message = text(params.message) ?? text(params.title) ??
    "A tool server needs an answer";
  return {
    request: {
      permissionKind: "mcp",
      title: `${server}: ${message}`,
      detail: { kind: "generic", summary: elicitationText(params, plain) },
      patterns: [text(meta?.tool_name) ?? server],
      alwaysPatterns: [],
    },
    choices: [
      ...choices,
      {
        id: "decline",
        label: "Decline",
        kind: "reject_once",
        result: elicitationAnswer("decline"),
      },
      {
        id: "cancel",
        label: "Cancel",
        kind: "reject_once",
        result: elicitationAnswer("cancel"),
      },
    ],
  };
}

function elicitationText(params: ObjectValue, plain: boolean): string {
  const meta = object(params._meta);
  const lines = [
    text(params.message) ?? text(params.description),
    text(params.url),
    meta?.tool_params == null
      ? undefined
      : JSON.stringify(meta.tool_params, null, 2),
    plain ? undefined : "OTK cannot answer this. It can only be declined here.",
  ];
  return lines.filter((line) => line).join("\n\n");
}

/** A request nobody could answer is refused instead of shown. */
export function answerable(approval: Approval): Approval {
  if (!approval.choices.length) throw new CodexError(-32602);
  return approval;
}
