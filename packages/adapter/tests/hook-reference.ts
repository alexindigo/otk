// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AdapterContext,
  AdapterError,
  type AdapterEvent,
  type HookCapabilityEntry,
  type HookControlCapability,
  type HookDecision,
  type HookManifest,
  type HookPolicy,
  type ReadCall,
  type RequestOffer,
  type SessionID,
  type TurnID,
} from "../mod.ts";

/** Ways to get hooks wrong, each caught by one conformance scenario. */
export type HookMutant =
  | "partial-manifest"
  | "split-manifest"
  | "idle-decisions"
  | "silent-claim"
  | "unlisted-hook"
  | "obliging-configure"
  | "careless-configure"
  | "double-report"
  | "missing-loop-guard"
  | "native-payload"
  | "probing-hooks"
  | "replaying-hooks"
  | "rewatching-hooks"
  | "deaf-unsubscribe"
  | "eager-hooks"
  | "early-offer"
  | "repeated-question"
  | "lasting-allow"
  | "saved-allow"
  | "ignored-allow"
  | "ignored-deny"
  | "hidden-decision"
  | "wordless-decision"
  | "deciding-ask"
  | "automated-human"
  | "timeout-allows"
  | "failure-allows"
  | "converted-decision"
  | "always-closed"
  | "deaf-to-end"
  | "deaf-to-abort"
  | "parting-denial";

/** A valid adapter that also reports each model request of a turn. */
export type HookVariant = "model-requests";

const observe: HookCapabilityEntry = { mode: "observe", decisions: [] };
const unsupported: HookCapabilityEntry = { mode: "unsupported", decisions: [] };
const manifest: HookManifest = {
  "session.start": observe,
  "session.end": unsupported,
  "prompt.before": { mode: "intercept", decisions: ["modify"] },
  "tool.before": observe,
  "tool.after": observe,
  "approval.before": {
    mode: "intercept",
    decisions: ["allow", "deny", "ask"],
    scope: "permission-gated",
  },
  "subagent.start": unsupported,
  "subagent.stop": unsupported,
  "turn.stop": observe,
  "context.compact": unsupported,
  "model.before": unsupported,
};

interface Turn {
  emit(event: AdapterEvent): void;
  finish(): void;
  /** Leaves the request to the user. */
  offer(request: RequestOffer): void;
}

interface Held extends Turn {
  readonly request: RequestOffer;
  readonly controller: AbortController;
}

type Failure = "timeout" | "failure" | "undeclared";

/** The hooks of the reference adapter, written without the shared kit. */
export class ReferenceHooks {
  readonly #policies = new Map<string, HookPolicy>();
  readonly #held = new Map<SessionID, Held>();
  readonly #allowed = new Set<string>();

  constructor(
    readonly context: AdapterContext,
    readonly counts: {
      toolRuns: number;
      approvalReplies: number;
      savedApprovals: number;
    },
    readonly mutant?: string,
  ) {}

  get reported(): HookManifest {
    if (this.mutant === "partial-manifest") {
      const { "model.before": _, ...rest } = manifest;
      return rest;
    }
    if (this.mutant === "idle-decisions") {
      return {
        ...manifest,
        "tool.after": { mode: "observe", decisions: ["deny"] },
      };
    }
    if (this.mutant === "model-requests") {
      return { ...manifest, "model.before": observe };
    }
    if (this.mutant === "unlisted-hook") {
      return { ...manifest, "tool.after": unsupported };
    }
    return manifest;
  }

  get holding(): boolean {
    return this.#held.size > 0;
  }

  control(active: (call: ReadCall) => void): HookControlCapability {
    return {
      manifest: (call) => {
        active(call);
        return Promise.resolve(
          this.mutant === "split-manifest"
            ? { ...this.reported, "session.end": observe }
            : this.reported,
        );
      },
      configure: async (subscriptions, call) => {
        active(call);
        for (const { hook, policy } of subscriptions) {
          this.#requireHonourable(hook, policy);
        }
        await call.beforeEffect();
        if (!subscriptions.length && this.mutant === "deaf-unsubscribe") return;
        this.#policies.clear();
        for (const { hook, policy } of subscriptions) {
          this.#policies.set(hook, policy);
        }
      },
    };
  }

  #requireHonourable(hook: string, { onError }: HookPolicy) {
    const entry = this.reported[hook];
    const absent = (!entry || entry.mode === "unsupported") &&
      this.mutant !== "obliging-configure";
    const open = entry?.mode === "intercept" && onError === "fail-closed" &&
      !entry.decisions.includes("deny") && this.mutant !== "careless-configure";
    if (!absent && !open) return;
    throw new AdapterError({
      category: "unsupported",
      effect: "none",
      retry: "never",
      code: "hook-policy",
      message: "The manifest cannot honour this subscription",
    });
  }

  #invoke(
    hook: string,
    signal: AbortSignal,
    facts: {
      readonly sessionID?: SessionID;
      readonly turnID?: TurnID;
      readonly stopHookActive?: boolean;
      readonly payload: Record<string, unknown>;
    },
  ): Promise<HookDecision> | undefined {
    const policy = this.#policies.get(hook) ??
      (this.mutant === "eager-hooks" || this.mutant === "unlisted-hook"
        ? { timeoutMs: 1000, onError: "fail-open" }
        : undefined);
    const { hooks, sink } = this.context;
    if (!hooks || !policy) return undefined;
    if (hook === "turn.stop" && this.mutant === "silent-claim") return;
    const { startToken } = sink;
    const invocation = { hook, startToken, ...facts };
    if (this.mutant === "native-payload") {
      invocation.payload = { tool: { run() {} } };
    }
    return hooks.invoke(invocation, policy, signal);
  }

  observe(
    hook: string,
    sessionID?: SessionID,
    turnID?: TurnID,
    payload: Record<string, unknown> = {},
  ) {
    const stopHookActive = hook === "turn.stop" &&
        this.mutant !== "missing-loop-guard"
      ? { stopHookActive: false }
      : {};
    void this.#invoke(hook, new AbortController().signal, {
      ...(sessionID ? { sessionID } : {}),
      ...(turnID ? { turnID } : {}),
      ...stopHookActive,
      payload,
    })?.catch(() => {});
  }

  turnStopped(sessionID: SessionID, turnID: TurnID, outcome: string) {
    this.observe("turn.stop", sessionID, turnID, { outcome });
  }

  /** The gated tool wants to run: asks OTK first if it subscribed. */
  askApproval(request: RequestOffer, turn: Turn) {
    const { sessionID, turnID } = request;
    this.#askModel(request);
    const times = this.mutant === "double-report" ? 2 : 1;
    for (let time = 0; time < times; time++) {
      this.observe("tool.before", sessionID, turnID, { tool: "gated" });
    }
    const held = { ...turn, request, controller: new AbortController() };
    if (this.#allowed.has(request.title)) return this.#run(held);
    const decision = this.#ask(held);
    if (!decision) return this.#offer(held);
    this.#held.set(sessionID, held);
    if (this.mutant === "early-offer") this.#offer(held);
    void decision.then((decision) => this.#carryOut(held, decision));
  }

  askAgain() {
    for (const held of this.#held.values()) void this.#ask(held);
  }

  #ask({ request, controller }: Held): Promise<HookDecision> | undefined {
    const { sessionID, turnID, title } = request;
    const { mutant } = this;
    const policy = this.#policies.get("approval.before");
    const answer = this.#invoke("approval.before", controller.signal, {
      sessionID,
      turnID,
      payload: { requestID: request.id, title },
    });
    if (!answer || !policy) return undefined;
    const fallback = (failure: Failure): HookDecision => {
      if (
        (failure === "timeout" && mutant === "timeout-allows") ||
        (failure === "failure" && mutant === "failure-allows") ||
        (failure === "undeclared" && mutant === "converted-decision")
      ) return { action: "allow" };
      return policy.onError === "fail-closed" || mutant === "always-closed"
        ? { action: "deny", reason: failure }
        : { action: "pass" };
    };
    return answer.then(
      (decision) =>
        ["allow", "deny", "ask", "pass"].includes(decision.action)
          ? decision
          : fallback("undeclared"),
      (error) => {
        const ended = controller.signal.aborted || mutant !== "parting-denial";
        if (error.category === "aborted" && ended) return { action: "pass" };
        return fallback(error.category === "internal" ? "failure" : "timeout");
      },
    );
  }

  #carryOut(held: Held, decision: HookDecision) {
    const { request, controller } = held;
    const parting = this.mutant === "parting-denial" &&
      decision.action === "deny";
    if (controller.signal.aborted && !parting) return;
    if (parting && !this.#held.has(request.sessionID)) {
      this.counts.approvalReplies++;
      return;
    }
    this.#held.delete(request.sessionID);
    const automated = request.automation === "allowed" ||
      this.mutant === "automated-human";
    if (decision.action === "allow" && automated) {
      if (this.mutant === "ignored-allow") {
        this.#conclude(held, "native");
        return held.finish();
      }
      this.counts.approvalReplies++;
      if (this.mutant === "lasting-allow") this.#allowed.add(request.title);
      if (this.mutant === "saved-allow") this.counts.savedApprovals++;
      this.#conclude(held, "hook", `Allowed: ${decision.reason}`);
      return this.#run(held);
    }
    if (
      decision.action === "deny" ||
      (decision.action === "ask" && this.mutant === "deciding-ask")
    ) {
      this.counts.approvalReplies++;
      this.#conclude(held, "hook", `Denied: ${decision.reason}`);
      return this.mutant === "ignored-deny" ? this.#run(held) : held.finish();
    }
    this.#offer(held);
  }

  #offer({ request, offer, emit }: Held) {
    offer(request);
    emit({ type: "request.upsert", request });
  }

  #run({ request, finish }: Held) {
    this.toolRan(request);
    finish();
  }

  toolRan({ sessionID, turnID }: RequestOffer) {
    this.counts.toolRuns++;
    this.observe("tool.after", sessionID, turnID, { tool: "gated" });
    this.#askModel({ sessionID, turnID });
  }

  /** The model is asked before a tool call and again with its result. */
  #askModel({ sessionID, turnID }: Pick<RequestOffer, "sessionID" | "turnID">) {
    if (this.mutant !== "model-requests") return;
    this.observe("model.before", sessionID, turnID, { kind: "sampling" });
  }

  #conclude(
    { request, emit }: Held,
    by: "hook" | "native" | "cancelled",
    reason?: string,
  ) {
    const { id: requestID, sessionID } = request;
    if (this.mutant !== "hidden-decision") {
      emit({ type: "request.upsert", request });
    }
    emit({
      type: "request.resolved",
      sessionID,
      requestID,
      by,
      reason: this.mutant === "wordless-decision" ? undefined : reason,
    });
  }

  /** The held request of a session is over without a decision. */
  endRequest(sessionID: SessionID, by: "native" | "cancelled") {
    const held = this.#held.get(sessionID);
    if (!held) return;
    if (this.mutant === (by === "native" ? "deaf-to-end" : "deaf-to-abort")) {
      return;
    }
    this.#held.delete(sessionID);
    held.controller.abort();
    this.#conclude(held, by);
    if (by === "native") held.finish();
  }

  stop() {
    this.#policies.clear();
    for (const held of this.#held.values()) {
      if (this.mutant !== "parting-denial") held.controller.abort();
    }
    this.#held.clear();
  }
}
