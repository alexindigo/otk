// SPDX-License-Identifier: LGPL-3.0-only
import {
  decideHook,
  type HookAsker,
  type HookEntry,
  type HookErrorDecision,
  hookErrorDecision,
  type HookErrorPolicy,
} from "./hooks.ts";

export interface HookSubscription {
  readonly hook: string;
  readonly policy: HookErrorPolicy;
}

interface AnyInvocation {
  readonly hook: string;
  readonly startToken: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** What one hook is about; the kit adds its name and the start. */
type Subject<Invocation> = Omit<Invocation, "hook" | "startToken">;

/** The hooks of one start: what OTK subscribed to, and the way to ask it. */
export interface StartHooks<Invocation, Decision> {
  /**
   * Refuses the whole list if the manifest cannot honour all of it. The
   * returned function replaces the subscriptions of this start.
   */
  prepare(subscriptions: readonly HookSubscription[]): () => void;
  /**
   * Asks OTK, see `decideHook`. Without a subscription there is nothing to wait
   * for, and it returns undefined at once. Decisions in `except` are impossible
   * this time and count as not listed.
   */
  ask(
    hook: string,
    subject: Subject<Invocation>,
    signal: AbortSignal,
    except?: readonly string[],
  ): Promise<Decision | HookErrorDecision | undefined> | undefined;
  /** Tells OTK what happened, if it subscribed. Never waits for the answer. */
  observe(hook: string, subject: Subject<Invocation>): void;
}

export interface StartHookOptions<Invocation, Decision> {
  /** Absent when OTK decides no hooks at all. */
  readonly host: HookAsker<Invocation, Decision> | undefined;
  readonly manifest: Readonly<Record<string, HookEntry>>;
  readonly startToken: string;
  /** Aborted when the start stops. */
  readonly signal: AbortSignal;
  /** The adapter's own error, of effect "none". */
  readonly refuse: (category: "invalid" | "unsupported", code: string) => Error;
}

/** Facts the harness did not tell are left out, not sent as undefined. */
function known<T extends object>(facts: T): T {
  return Object.fromEntries(
    Object.entries(facts).filter(([, value]) => value !== undefined),
  ) as T;
}

export function createStartHooks<Invocation extends AnyInvocation, Decision>(
  { host, manifest, startToken, signal: start, refuse }: StartHookOptions<
    Invocation,
    Decision
  >,
): StartHooks<Invocation, Decision> {
  let policies: ReadonlyMap<string, HookErrorPolicy> = new Map();

  function accepted(
    { hook, policy }: HookSubscription,
  ): [string, HookErrorPolicy] {
    if (!(policy.timeoutMs > 0)) throw refuse("invalid", "invalid-hook-policy");
    const entry = Object.hasOwn(manifest, hook) ? manifest[hook] : undefined;
    if (!host || !entry || !hookErrorDecision(hook, entry, policy)) {
      throw refuse("unsupported", "hook-policy-not-supported");
    }
    return [hook, policy];
  }

  function ask(
    hook: string,
    subject: Subject<Invocation>,
    signal: AbortSignal,
    except: readonly string[] = [],
  ) {
    const policy = policies.get(hook);
    if (!host || !policy) return undefined;
    const { mode, decisions } = manifest[hook];
    const { payload } = subject as Pick<Invocation, "payload">;
    const invocation = known({
      ...subject,
      hook,
      startToken,
      payload: known(payload),
    }) as unknown as Invocation;
    return decideHook(
      host,
      { mode, decisions: decisions.filter((kind) => !except.includes(kind)) },
      invocation,
      policy,
      AbortSignal.any([start, signal]),
    );
  }

  return {
    prepare(subscriptions) {
      const next = new Map(subscriptions.map(accepted));
      if (next.size !== subscriptions.length) {
        throw refuse("invalid", "duplicate-hook-subscription");
      }
      return () => {
        policies = next;
      };
    },
    ask,
    observe(hook, subject) {
      void ask(hook, subject, start)?.catch(() => {});
    },
  };
}
