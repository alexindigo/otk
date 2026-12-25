// SPDX-License-Identifier: LGPL-3.0-only

/** What the manifest says about one hook. */
export interface HookEntry {
  readonly mode: "intercept" | "observe" | "unsupported";
  readonly decisions: readonly string[];
}

/** How long to wait for a decision, and what to do without one. */
export interface HookErrorPolicy {
  readonly timeoutMs: number;
  readonly onError: "fail-open" | "fail-closed";
}

/** What an adapter does at a hook that got no decision. */
export type HookErrorDecision =
  | { readonly action: "pass" }
  | { readonly action: "deny"; readonly reason: string }
  | { readonly action: "stop"; readonly reason: string };

/** The part of OTK's hook channel that this kit uses. */
export interface HookAsker<Invocation, Decision> {
  /** Settles at the latest when the signal aborts. */
  invoke(
    invocation: Invocation,
    policy: HookErrorPolicy,
    signal: AbortSignal,
  ): Promise<Decision>;
}

/** Timers take no longer delay than this; a longer one would fire at once. */
const longestDelayMs = 2 ** 31 - 1;

/** Hooks where failing closed means that the work does not go on. */
const stopHooks: ReadonlySet<string> = new Set(["turn.stop", "subagent.stop"]);

/**
 * The decision `onError` asks for when a hook times out or fails. Undefined
 * means that the harness cannot honour the policy at this hook, because nothing
 * can be decided there or because it cannot deny: refuse such a subscription.
 * Letting the action through instead would fail open unnoticed.
 */
export function hookErrorDecision(
  hook: string,
  { mode, decisions }: HookEntry,
  { onError }: Pick<HookErrorPolicy, "onError">,
  reason: string = `OTK did not decide ${hook} in time`,
): HookErrorDecision | undefined {
  if (mode === "unsupported") return undefined;
  if (mode === "observe" || onError === "fail-open") return { action: "pass" };
  if (stopHooks.has(hook)) return { action: "stop", reason };
  return decisions.includes("deny") ? { action: "deny", reason } : undefined;
}

/** Whether the manifest entry allows this answer; `pass` always is. */
function isDeclared({ decisions }: HookEntry, answer: unknown): boolean {
  if (!answer || typeof answer !== "object" || !("action" in answer)) {
    return false;
  }
  const { action } = answer;
  return typeof action === "string" &&
    (action === "pass" || decisions.includes(action));
}

/** The channel's own errors: "aborted" once the start or the wait is over. */
function hasCategory(error: unknown, category: string): boolean {
  return error instanceof Error && "category" in error &&
    error.category === category;
}

/**
 * Asks OTK for the decision of one hook. A timeout, a failure and an answer the
 * manifest entry does not list give what the policy's `onError` asks for; at an
 * observe-only hook every answer means `pass`. Undefined means that nobody
 * decides any more, because `signal` aborted or the start is over: leave the
 * harness alone.
 */
export async function decideHook<
  Invocation extends { readonly hook: string },
  Decision,
>(
  host: HookAsker<Invocation, Decision>,
  entry: HookEntry,
  invocation: Invocation,
  policy: HookErrorPolicy,
  signal: AbortSignal,
): Promise<Decision | HookErrorDecision | undefined> {
  const { hook } = invocation;
  const late = hookErrorDecision(hook, entry, policy);
  const invalid = hookErrorDecision(
    hook,
    entry,
    policy,
    `OTK gave no valid decision for ${hook}`,
  );
  if (!late || !invalid) {
    throw new Error(`${hook} cannot be asked with ${policy.onError}`);
  }
  const waiting = new AbortController();
  const cancel = () => waiting.abort(signal.reason);
  if (signal.aborted) cancel();
  signal.addEventListener("abort", cancel, { once: true });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    waiting.abort(new DOMException(`${hook} timed out`, "TimeoutError"));
  }, Math.min(policy.timeoutMs, longestDelayMs));
  try {
    const answer = await host.invoke(invocation, policy, waiting.signal);
    if (signal.aborted) return undefined;
    if (entry.mode === "observe") return { action: "pass" };
    return isDeclared(entry, answer) ? answer : invalid;
  } catch (error) {
    if (signal.aborted) return undefined;
    if (expired) return late;
    if (hasCategory(error, "aborted")) return undefined;
    return hasCategory(error, "unavailable") ? late : invalid;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}
