// SPDX-License-Identifier: LGPL-3.0-only
/** Which permission and questions a session's composer dock shows. Each
 * decision takes its previous value; the view only remembers it. */
import {
  entityKey,
  type PermissionRequest,
  type QuestionRequest,
  type SessionLookup,
} from "@otk/protocol";
import { type EntityStateStore, permissionVisible } from "./entity-state.ts";
import { oldestPermission } from "./permissions.ts";
import { type RequestLifetimes, surfaceRequest } from "./request-lifetime.ts";
import type { ServerResources } from "./server-resources.ts";
import type { Selection } from "./session.ts";

/** At most one is set: `request` can be answered, `held` only keeps its place. */
export interface PermissionDockState {
  request?: PermissionRequest;
  held?: PermissionRequest;
}

/** Lookups are read only when a decision needs them, so a reactive caller
 * depends on no more than it used. */
export interface RequestDockFacts<T> {
  sessionID: string;
  /** Verified, pending, undismissed requests of the session's family. */
  pending: readonly T[];
  /** The server's transport, not its harness. */
  connected: boolean;
  linked(sessionID: string): boolean;
  entry: SessionLookup;
  entities(): EntityStateStore;
  attention: Pick<RequestLifetimes, "get" | "draft">;
}

export function requestDockFacts<T>(
  resources: Pick<
    ServerResources,
    "connected" | "linked" | "entry" | "inbox"
  >,
  target: Selection,
  attention: RequestDockFacts<T>["attention"],
  pending: readonly T[],
): RequestDockFacts<T> {
  const { sidecarId, sessionID } = target;
  return {
    sessionID,
    pending,
    connected: resources.connected(sidecarId),
    linked: (id) => resources.linked(sidecarId, id),
    entry: (id) => resources.entry(sidecarId, id),
    entities: () => resources.inbox(sidecarId).entities,
    attention,
  };
}

const emptyDock: PermissionDockState = {};

/** Returns `previous` itself while the same request stays shown or held. */
export function nextPermissionDock(
  previous: PermissionDockState | undefined,
  facts: RequestDockFacts<PermissionRequest>,
): PermissionDockState {
  const { attention, linked } = facts;
  const request = oldestPermission(
    surfaceRequest(
      facts.pending,
      previous?.request,
      facts.connected,
      ({ sessionID }) => linked(sessionID),
      ({ sessionID, id }) => permissionVisible(facts.entities(), sessionID, id),
      ({ id }) => attention.draft("permission", id) !== undefined,
    ),
    facts.sessionID,
    facts.entry,
  );
  if (request) return previous?.request === request ? previous : { request };
  const held = previous?.request ?? previous?.held;
  if (
    !held || !linked(held.sessionID) ||
    attention.get("permission", held.id)?.dismissed
  ) return emptyDock;
  const evidence = facts.entities().get(entityKey("session", held.sessionID))
    ?.evidence;
  // The native tombstone can precede the inbox phase. Never keep controls
  // actionable during that gap, but do not collapse their layout either.
  if (
    evidence?.permissionSlotHeld ||
    evidence?.requests?.permissions.some(({ id }) => id === held.id)
  ) return previous?.held === held ? previous : { held };
  return emptyDock;
}

/** The first question is the one on screen, so it is the one an interruption
 * can retain. The array is always new; its requests keep their identity. */
export function nextQuestionSurface(
  previous: readonly QuestionRequest[] | undefined,
  facts: RequestDockFacts<QuestionRequest>,
): QuestionRequest[] {
  const { attention } = facts;
  return surfaceRequest(
    facts.pending,
    previous?.[0],
    facts.connected,
    ({ sessionID }) => facts.linked(sessionID),
    ({ id }) =>
      attention.get("question", id)?.form?.fresh === false ? undefined : true,
    ({ id }) => attention.draft("question", id) !== undefined,
  );
}
