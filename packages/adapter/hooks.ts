// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterCall, ReadCall } from "./errors.ts";
import type { SessionID, TurnID } from "./ids.ts";
import type { OpenString } from "./open.ts";

/**
 * The hooks OTK knows, and the keys an adapter puts in `payload` for each. A
 * key marked `?` is left out when the harness does not tell. Payloads hold
 * JSON-safe values only: no native handles, streams or credentials. The
 * session, the turn and `stopHookActive` are fields of the invocation instead.
 *
 * | Hook | Keys |
 * |---|---|
 * | `session.start` | `origin` (`"new"`, `"resume"`, `"load"`, `"fork"`, `"clear"`, `"compact"`), `title?`, `model?`, `parentSessionID?` |
 * | `session.end` | `reason` (such as `"deleted"`, `"archived"` or `"closed"`) |
 * | `prompt.before` | `parts` (`PromptPart[]`), `delivery?`, `correlation?`, `messageID?` |
 * | `tool.before` | `tool` (name), `input`, `callID?`, `parentCallID?`, `messageID?`, `agent?`, `mcpServer?` |
 * | `tool.after` | the keys of `tool.before`, `status` (`"completed"` or `"failed"`), `output?`, `error?`, `durationMs?` |
 * | `approval.before` | `requestID`, `title`, `action`, `automation` (with `"human-only"` an `allow` still asks the user), `detail?`, `choices` (`RequestChoice[]`), `tool?`, `callID?` |
 * | `subagent.start` | `agentID?`, `agentType?`, `childSessionID?`, `taskID?`, `startedAt?` |
 * | `subagent.stop` | the keys of `subagent.start`, `status`, `lastMessage?` |
 * | `turn.stop` | `outcome?`, `lastMessage?`, `backgroundTasks?` (`TaskID[]`) |
 * | `context.compact` | `phase` (`"before"` or `"after"`), `trigger?` (`"manual"` or `"auto"`), `instructions?`, `summary?` |
 * | `model.before` | `kind?` (such as `"sampling"` or `"compaction"`), `model?`, `system?`, `messages?`, `options?`, `attempt?` |
 */
export type CoreHookName =
  | "session.start"
  | "session.end"
  | "prompt.before"
  | "tool.before"
  | "tool.after"
  | "approval.before"
  | "subagent.start"
  | "subagent.stop"
  | "turn.stop"
  | "context.compact"
  | "model.before";

export type HookName = OpenString<CoreHookName>;

export type HookDecisionKind = OpenString<
  "allow" | "deny" | "modify" | "inject-context" | "continue" | "stop" | "ask"
>;

/** What a harness really lets OTK do at one hook. */
export interface HookCapabilityEntry {
  /** An answer has an effect only with "intercept". */
  readonly mode: "intercept" | "observe" | "unsupported";
  /** `pass` is always possible, so it is never listed. */
  readonly decisions: readonly HookDecisionKind[];
  readonly scope?: OpenString<"all" | "permission-gated" | "otk-outbound">;
}

/** Entries by hook name. Names OTK does not know are kept. */
export type HookManifest = Readonly<Record<string, HookCapabilityEntry>>;

export interface HookPolicy {
  readonly timeoutMs: number;
  /**
   * What the adapter does when no answer arrives in time, or one its manifest
   * does not list for the hook.
   */
  readonly onError: "fail-open" | "fail-closed";
}

export interface HookInvocation {
  readonly hook: HookName;
  readonly startToken: string;
  readonly sessionID?: SessionID;
  /** Absent for hooks outside a turn, such as `session.start`. */
  readonly turnID?: TurnID;
  /**
   * Always present on `turn.stop` and `subagent.stop`: true when an earlier
   * `continue` already kept the same work going.
   */
  readonly stopHookActive?: boolean;
  /** Keys per hook: see `CoreHookName`. */
  readonly payload: Readonly<Record<string, unknown>>;
}

export type HookDecision =
  /** The harness goes on as it would without the hook. */
  | { readonly action: "pass" }
  | { readonly action: "allow"; readonly reason?: string }
  | { readonly action: "deny"; readonly reason: string }
  | { readonly action: "ask"; readonly reason?: string }
  | {
    readonly action: "modify";
    /** Replaces whole top-level keys of the payload; other keys stay. */
    readonly patch: Readonly<Record<string, unknown>>;
    readonly injectContext?: string;
  }
  | { readonly action: "inject-context"; readonly context: string }
  | { readonly action: "continue"; readonly prompt?: string }
  | { readonly action: "stop"; readonly reason?: string };

export interface AdapterHookHost {
  /**
   * Asks OTK for a decision. It always settles, or rejects with an
   * `AdapterError` of effect "none". On a timeout or a failure the adapter
   * follows `policy.onError`. Category "aborted" means that the signal aborted
   * or the start is over: then nothing is decided and the adapter leaves the
   * harness alone.
   */
  invoke(
    invocation: HookInvocation,
    policy: HookPolicy,
    signal: AbortSignal,
  ): Promise<HookDecision>;
}

export interface HookControlCapability {
  manifest(call: ReadCall): Promise<HookManifest>;
  /**
   * Replaces all subscriptions of this start. Until the first call the adapter
   * asks OTK nothing and the harness behaves as it does on its own.
   */
  configure?(
    subscriptions: readonly {
      readonly hook: HookName;
      readonly policy: HookPolicy;
    }[],
    call: AdapterCall,
  ): Promise<void>;
}
