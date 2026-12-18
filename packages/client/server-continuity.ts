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
  reload?: "advisory" | "required";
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
      reload: state.reason === "assets" ? "advisory" : "required",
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

/** The upgrade the page's own server calls for, as one key, or nothing
 * (addendum 6, rule 4). Only the server that served this page can be reached
 * by reloading it: a remote server's build never reloads local assets. */
export function autoUpgradeKey(
  state: ServerContinuity,
  memory: ContinuityMemory,
): string | undefined {
  if (state.kind !== "updated" || !memory.page) return;
  // While the server is still being checked, Reload only checks again; the
  // upgrade waits until the check finds it back.
  if (state.outage && state.outage.check.kind !== "back") return;
  return `${state.reason}:${state.build ?? `protocol-${state.protocol}`}`;
}

/** Whether this target's one automatic upgrade was already spent, without
 * spending it. An attempt is spent only when the page navigates to it. */
export function upgradeSpent(
  storage: Pick<Storage, "getItem"> | null,
  name: string,
  key: string,
  claimed: Set<string> = memoryClaims,
): boolean {
  if (claimed.has(key)) return true;
  try {
    return storage?.getItem(name) === key;
  } catch {
    // Without storage, one attempt per page.
    return false;
  }
}

/** One automatic upgrade per target: if the page came back on the old build,
 * the notice offers Reload instead of reloading again. Spend it only as the
 * page navigates, after the server answered (`autoUpgradeKey`). */
export function claimUpgrade(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  name: string,
  key: string,
  claimed: Set<string> = memoryClaims,
): boolean {
  try {
    if (storage) {
      if (storage.getItem(name) === key) return false;
      storage.setItem(name, key);
      return true;
    }
  } catch {
    // Without storage, one attempt per page.
  }
  if (claimed.has(key)) return false;
  claimed.add(key);
  return true;
}
const memoryClaims = new Set<string>();

export const SERVER_RELOAD = "server.reload";
export const SERVER_RELOAD_LABEL = "Reload";
export const SERVER_DISMISS_OUTAGE = "server.dismiss-outage";
