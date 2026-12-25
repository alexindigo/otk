// SPDX-License-Identifier: LGPL-3.0-only
import type { StartHooks } from "./start-hooks.ts";

/** The part of a native request, as offered to OTK, that the gate looks at. */
export interface GatedRequest {
  readonly id: string;
  readonly kind: string;
  readonly automation: "allowed" | "human-only";
  readonly title: string;
  readonly action?: string;
  readonly nativeKind?: string;
  readonly detail?: unknown;
  readonly payload?: unknown;
  readonly choices?: readonly unknown[];
}

/** What to do with a request once OTK's hook has answered. */
export type ApprovalVerdict =
  /** Offer it to the user, as without a hook. */
  | { readonly action: "ask" }
  | {
    readonly action: "allow";
    /** The native choice that approves this one request only. */
    readonly choiceID: string;
    readonly reason?: string;
  }
  | { readonly action: "deny"; readonly reason: string };

/** A request that OTK's hook has not decided yet; the user does not see it. */
export interface HeldApproval {
  /** Aborted when the request is dropped. */
  readonly signal: AbortSignal;
  /** Call right before the request is offered or reported as resolved. */
  end(): void;
}

export interface ApprovalSubject<Request, Subject> {
  readonly request: Request;
  /** Native choice that approves once, if this request has exactly that. */
  readonly allowOnce: string | undefined;
  readonly subject: Subject;
  /** Not called once the request has been cancelled or dropped. */
  carryOut(verdict: ApprovalVerdict, held: HeldApproval): Promise<void> | void;
}

export interface ApprovalGate<Request, Subject> {
  /**
   * Holds a request and asks OTK's `approval.before` hook about it. False when
   * it is to be offered at once: OTK did not subscribe, or was asked before.
   */
  hold(approval: ApprovalSubject<Request, Subject>): boolean;
  /** The held requests, also those whose decision is being carried out. */
  held(): readonly Request[];
  /**
   * Cancels the hook of each matching request that still waits for its answer:
   * the request ended natively or its turn was aborted. Returns them.
   */
  cancel(matches?: (request: Request) => boolean): readonly Request[];
  /** The harness is gone: gives up all held requests and returns them. */
  drop(): readonly Request[];
}

/** The payload of `approval.before`. */
export function approvalPayload(
  request: GatedRequest,
  tool: { readonly tool?: string; readonly callID?: string } = {},
): Readonly<Record<string, unknown>> {
  return {
    requestID: request.id,
    title: request.title,
    action: request.action ?? request.nativeKind ?? request.kind,
    automation: request.automation,
    detail: request.detail ?? request.payload,
    choices: request.choices ?? [],
    ...tool,
  };
}

/** Whether a hook may approve this request instead of a human. */
export function isAutomatable(
  { kind, automation }: Pick<GatedRequest, "kind" | "automation">,
): boolean {
  return kind === "approval" && automation === "allowed";
}

/** What a declared answer of the `approval.before` hook means for a request. */
export function approvalVerdict(
  request: GatedRequest,
  allowOnce: string | undefined,
  decision: { readonly action: string; readonly reason?: string },
): ApprovalVerdict {
  const { action, reason } = decision;
  if (action === "deny") return { action, reason: reason ?? "" };
  if (
    action !== "allow" || !isAutomatable(request) || allowOnce === undefined
  ) return { action: "ask" };
  return { action, choiceID: allowOnce, reason };
}

/** How a request that a hook decided is reported to the user. */
export function verdictReason(
  { action, reason }: Exclude<ApprovalVerdict, { readonly action: "ask" }>,
): string {
  const outcome = action === "allow" ? "Allowed" : "Denied";
  return reason ? `${outcome}: ${reason}` : outcome;
}

/** The held requests of one start. */
export function createApprovalGate<
  Request extends GatedRequest,
  Invocation,
  Decision extends { readonly action: string; readonly reason?: string },
>(
  hooks: StartHooks<Invocation, Decision>,
): ApprovalGate<Request, Omit<Invocation, "hook" | "startToken">> {
  interface Entry {
    readonly request: Request;
    readonly lifetime: AbortController;
    answered: boolean;
  }
  const asked = new Set<string>();
  const entries = new Map<string, Entry>();

  function remove(matches: (entry: Entry) => boolean): readonly Request[] {
    return [...entries.values()].filter(matches).map((entry) => {
      entries.delete(entry.request.id);
      entry.lifetime.abort();
      return entry.request;
    });
  }

  return {
    hold({ request, allowOnce, subject, carryOut }) {
      const { id } = request;
      if (entries.has(id)) return true;
      if (asked.has(id)) return false;
      const lifetime = new AbortController();
      const { signal } = lifetime;
      const answer = hooks.ask(
        "approval.before",
        subject,
        signal,
        isAutomatable(request) && allowOnce === undefined ? ["allow"] : [],
      );
      if (!answer) return false;
      asked.add(id);
      const entry: Entry = { request, lifetime, answered: false };
      entries.set(id, entry);
      const end = () => {
        if (entries.get(id) === entry) entries.delete(id);
      };
      void (async () => {
        const decision = await answer;
        if (!decision || signal.aborted) return;
        entry.answered = true;
        await carryOut(approvalVerdict(request, allowOnce, decision), {
          signal,
          end,
        });
      })().catch(() => {}).finally(end);
      return true;
    },
    held: () => [...entries.values()].map(({ request }) => request),
    cancel: (matches = () => true) =>
      remove((entry) => !entry.answered && matches(entry.request)),
    drop: () => remove(() => true),
  };
}
