// SPDX-License-Identifier: LGPL-3.0-only
export const UNREACHABLE_GRACE_MS = 10_000;

export interface ServerIdentity {
  build?: string;
  instance?: string;
}
/** HTTP reachability during a noticed outage, independent of socket admission. */
export type ServerCheck =
  & { readonly attempts: number }
  & (
    | {
      readonly kind: "waiting";
      readonly nextCheckAt: number;
      readonly waitMs: number;
    }
    | { readonly kind: "checking" }
    | { readonly kind: "back" }
  );
export type UpdateReason = "assets" | "protocol" | "welcome" | "attachment";
type Updated = {
  kind: "updated";
  reason: UpdateReason;
  build?: string;
  protocol?: number;
  refused?: string;
};
export type ServerCardCheck = ServerCheck | {
  readonly kind: "updated";
  readonly reason: UpdateReason;
};
export type ServerContinuity =
  & (
    | { kind: "away" | "unreachable"; since: number; refused?: string }
    | {
      kind: "live";
      restarted?: { instance: string; updated: boolean };
      refused?: string;
    }
    | Updated
  )
  & { outage?: { readonly since: number; readonly check: ServerCheck } };

export interface ContinuityMemory {
  /** Present only for the connection that served this page. */
  page?: { build?: string };
  baseline?: ServerIdentity;
  current?: ServerIdentity;
}

export function lost(state: ServerContinuity, now: number): ServerContinuity {
  return state.kind === "live" ||
      (state.kind === "updated" && state.reason === "assets")
    ? { kind: "away", since: now }
    : state;
}

export function graceElapsed(state: ServerContinuity): ServerContinuity {
  return state.kind === "away" ? { ...state, kind: "unreachable" } : state;
}

export function reached(state: ServerContinuity): ServerContinuity {
  return state.kind === "away" || state.kind === "unreachable"
    ? { kind: "live" }
    : state;
}

export function welcomed(
  state: ServerContinuity,
  memory: ContinuityMemory,
  seen: ServerIdentity,
): { state: ServerContinuity; memory: ContinuityMemory } {
  const next = { ...memory, current: seen };
  if (newPageBuild(memory, seen.build)) {
    return {
      state: outdated(state, "assets", { build: seen.build }),
      memory: next,
    };
  }
  if (!memory.baseline) {
    return { state: { kind: "live" }, memory: { ...next, baseline: seen } };
  }
  const updated = !memory.page && seen.build !== memory.baseline.build;
  if (updated) next.baseline = seen;
  const restarted =
    seen.instance && (updated || seen.instance !== memory.current?.instance)
      ? { instance: seen.instance, updated }
      : undefined;
  return {
    state: restarted ? { kind: "live", restarted } : { kind: "live" },
    memory: next,
  };
}

/** Only a different build on the serving origin can be reached by page reload. */
export function newPageBuild(
  memory: ContinuityMemory,
  build?: string,
): boolean {
  const expected = memory.page?.build ?? memory.baseline?.build;
  return !!(memory.page && expected && build && build !== expected);
}

export function outdated(
  state: ServerContinuity,
  reason: UpdateReason,
  facts: { build?: string; protocol?: number },
): Updated {
  return state.kind === "updated" && state.reason === reason &&
      state.build === facts.build && state.protocol === facts.protocol
    ? state
    : { kind: "updated", reason, ...facts };
}

export function refused(
  state: ServerContinuity,
  reason?: string,
): ServerContinuity {
  return (state.kind === "live" && !state.outage) || state.refused === reason
    ? state
    : { ...state, refused: reason };
}

/** The actionable problem shown by both server presentations. */
export function serverProblem(
  state: ServerContinuity | undefined,
  label: string,
): {
  title: string;
  body: string;
  refusal?: string;
  key: string;
  check?: ServerCardCheck;
  outage?: NonNullable<ServerContinuity["outage"]>;
} | undefined {
  if (state?.kind === "updated") {
    return {
      title: `${label} was updated`,
      body: "Drafts are kept",
      refusal: state.refused,
      key: `updated:${state.reason}:${
        state.build ?? `protocol-${state.protocol}`
      }`,
      check: { kind: "updated", reason: state.reason },
    };
  }
  if (state?.outage) {
    const { since, check } = state.outage;
    return {
      title: check.kind === "back"
        ? `${label} is back`
        : `Can't reach ${label}`,
      body: check.kind === "back"
        ? "Reload when you're ready."
        : check.kind === "checking"
        ? "Checking now..."
        : "Checking connection",
      refusal: state.refused,
      key: `unreachable:${since}`,
      check,
      outage: state.outage,
    };
  }
  if (state?.kind === "away" && state.refused) {
    return {
      title: `Can't reach ${label}`,
      body: state.refused,
      refusal: state.refused,
      key: `unreachable:${state.since}`,
    };
  }
}

export const SERVER_RELOAD = "server.reload";
export const SERVER_RELOAD_LABEL = "Reload";
export const SERVER_DISMISS_OUTAGE = "server.dismiss-outage";
