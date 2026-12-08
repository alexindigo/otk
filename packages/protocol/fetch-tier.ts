// SPDX-License-Identifier: LGPL-3.0-only

export type FetchTier = 1 | "1a" | 2 | 3;

export const FETCH_SLOTS: Readonly<Record<FetchTier, number>> = Object.freeze({
  1: 1,
  "1a": 1,
  2: 2,
  3: 1,
});
export const LATEST_FETCH_PER_PROJECT = 5;
export const LATEST_FETCH_PER_CONNECTION = 50;

/** The URL owns selection when present, including on the first attachment. */
export function fetchSelection(
  route: string | undefined,
  persisted: string | undefined,
): string | undefined {
  return route ?? persisted;
}

export interface FetchSession {
  id: string;
  /** OTK project record; discovery or unseen history alone does not qualify. */
  project?: { id: string; inactive: boolean };
  timeUpdated?: number;
  running?: boolean;
  /** Only currently answerable human asks, including pending forms. */
  pending?: readonly {
    kind: "permission" | "question" | "form";
    autoApproved?: boolean;
  }[];
  /** Browser observation time, not the provider's terminal timestamp. */
  finishWitnessedAt?: number;
  lastViewedAt?: number;
  definitive?: "gone" | "access" | "provider" | "invalid";
}

export interface FetchTierContext {
  selected?: string;
  /** This browser's viewed, persisted checkpoints, not all resident bodies. */
  cached: ReadonlySet<string>;
  /** Undefined on first use: a historical finish is not an attention edge. */
  disconnectWatermark?: number;
  latest?: ReadonlySet<string>;
}

/** Classification is independent of queue occupancy; only admission uses slots. */
export function fetchTier(
  session: FetchSession,
  ctx: FetchTierContext,
): FetchTier | undefined {
  if (session.definitive) return undefined;
  if (session.id === ctx.selected) return 1;
  if (session.pending?.some((ask) => !ask.autoApproved)) return "1a";
  if (
    ctx.disconnectWatermark !== undefined &&
    session.finishWitnessedAt !== undefined &&
    session.finishWitnessedAt >
      Math.max(ctx.disconnectWatermark, session.lastViewedAt ?? -Infinity)
  ) return "1a";
  if (ctx.cached.has(session.id) || session.running) return 2;
  if (session.project?.inactive === false && ctx.latest?.has(session.id)) {
    return 3;
  }
}

/** Rank after excluding the selected, attention, cached, running and terminal
 * targets. Use provider time, never index arrival or browser recency. */
export function latestFetchSessions(
  sessions: Iterable<FetchSession>,
  ctx: Omit<FetchTierContext, "latest">,
): ReadonlySet<string> {
  const higher: FetchTierContext = {
    selected: ctx.selected,
    cached: ctx.cached,
    disconnectWatermark: ctx.disconnectWatermark,
  };
  const byProject = new Map<string, FetchSession[]>();
  for (const session of sessions) {
    const project = session.project;
    if (
      project?.inactive !== false || session.timeUpdated === undefined ||
      session.definitive || fetchTier(session, higher) !== undefined
    ) continue;
    let rows = byProject.get(project.id);
    if (!rows) byProject.set(project.id, rows = []);
    rows.push(session);
    rows.sort((a, b) =>
      b.timeUpdated! - a.timeUpdated! ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
    if (rows.length > LATEST_FETCH_PER_PROJECT) rows.pop();
  }
  const result = new Set<string>();
  for (const rows of byProject.values()) {
    for (const { id } of rows) result.add(id);
  }
  return result;
}

export interface FetchAdmission {
  selected?: string;
  selectedAdmitted: boolean;
  historyComplete: boolean;
  tier2Queued: number;
  inFlight: Readonly<Record<FetchTier, number>>;
  latestAdmitted: number;
}

/** Pass the server admission edge for tier 1, not the start of a browser read. */
export function fetchTierCanAdmit(
  tier: FetchTier,
  state: FetchAdmission,
): boolean {
  if (state.inFlight[tier] >= FETCH_SLOTS[tier]) return false;
  if (tier === 1 || tier === "1a") return true;
  if (state.selected !== undefined && !state.selectedAdmitted) return false;
  if (tier === 2) return true;
  return state.historyComplete && state.tier2Queued === 0 &&
    state.inFlight[2] === 0 &&
    state.latestAdmitted < LATEST_FETCH_PER_CONNECTION;
}

/** Terminal classification stops demand; supersession keeps the same tier
 * and waits for its caller's next version or readiness edge. */
export function fetchBodyKind(
  session: FetchSession,
  ctx: FetchTierContext,
): "delta" | "full" | undefined {
  if (fetchTier(session, ctx) === undefined) return undefined;
  return ctx.cached.has(session.id) ? "delta" : "full";
}

export function fetchCanPersist(tier: FetchTier, viewed: boolean): boolean {
  return tier !== 3 && viewed;
}
