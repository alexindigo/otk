// SPDX-License-Identifier: LGPL-3.0-only
// deno-lint-ignore-file ban-types
// The string intersection retains known-literal completions without closing the set.
// Draft 9 G3-G4: each readerFallback describes reading an unknown value.

/** Draft 9 G3: retain known literal completions without closing a value set. */
export type OpenValue<Known extends string> = Known | (string & {});

/** Draft 9 A9. */
export const knownInstanceStatuses = [
  "connecting",
  "connected",
  "reconnecting",
  "unavailable",
] as const;
type KnownInstanceStatus = typeof knownInstanceStatuses[number];
/** Draft 9 G4: readerFallback = `unavailable`, with the given text. */
export type InstanceStatus = KnownInstanceStatus | (string & {});

/** Draft 9 A2. */
export const knownCheckStates = ["present", "missing", "unknown"] as const;
type KnownCheckState = typeof knownCheckStates[number];
/** Draft 9 A2: readerFallback = `unknown`, never `present`. */
export type CheckState = KnownCheckState | (string & {});

/** Draft 9 A3. */
export const knownStopIntents = ["detach", "restart"] as const;
type KnownStopIntent = typeof knownStopIntents[number];
/** Draft 9 A3: readerFallback = `detach`. */
export type StopIntent = KnownStopIntent | (string & {});

/** Draft 9 A9. */
export const knownFailureOutcomes = [
  "unknown",
  "unavailable",
  "rejected",
] as const;
type KnownFailureOutcome = typeof knownFailureOutcomes[number];
/** Draft 9 G4: readerFallback = `unknown`. */
export type FailureOutcome = KnownFailureOutcome | (string & {});

/** Draft 9 A9. */
export const knownFailureCodes = [
  "provider-auth",
  "stale",
  "stale-epoch",
  "identity-contradiction",
  "dependency-missing",
  "absent",
  "aborted",
  "not-owned",
  "port-in-use",
] as const;
type KnownFailureCode = typeof knownFailureCodes[number];
/** Draft 9 A9 and G4: readerFallback = no code-specific handling; keep outcome and safe text. */
export type FailureCode = KnownFailureCode | (string & {});

/** Draft 9 B2. */
export const knownProcessStates = [
  "running",
  "exited",
  "stale",
  "unknown",
] as const;
type KnownProcessState = typeof knownProcessStates[number];
/** Draft 9 B2 and G4: readerFallback = `unknown`. */
export type ProcessState = KnownProcessState | (string & {});

/** Draft 9 B2. */
export const knownRouteDirections = [
  "otk-to-place",
  "host-to-place",
  "place-to-otk",
] as const;
type KnownRouteDirection = typeof knownRouteDirections[number];
/** Draft 9 B2, B4 and G5: readerFallback = unsupported; do not open a route. */
export type RouteDirection = KnownRouteDirection | (string & {});

/** Draft 9 B2. */
export const knownRouteStates = ["pending", "ready", "failed"] as const;
type KnownRouteState = typeof knownRouteStates[number];
/** Draft 9 B2 and G4: readerFallback = unavailable, not ready. */
export type RouteState = KnownRouteState | (string & {});

/** Draft 9 B5. */
export const knownHomeShares = ["exclusive", "shared"] as const;
type KnownHomeShare = typeof knownHomeShares[number];
/** Draft 9 B5 and G5: readerFallback = unsupported; do not assume shared custody. */
export type HomeShare = KnownHomeShare | (string & {});

/** Draft 9 A5. */
export const knownWorkspaceKinds = ["directory"] as const;
type KnownWorkspaceKind = typeof knownWorkspaceKinds[number];
/** Draft 9 A5 and G4: readerFallback = opaque workspace without directory semantics. */
export type WorkspaceKind = KnownWorkspaceKind | (string & {});
