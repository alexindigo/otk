// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type CheckState,
  type FailureCode,
  type FailureOutcome,
  type HomeShare,
  type InstanceStatus,
  knownCheckStates,
  knownFailureCodes,
  knownFailureOutcomes,
  knownHomeShares,
  knownInstanceStatuses,
  knownProcessStates,
  knownRouteDirections,
  knownRouteStates,
  knownStopIntents,
  knownWorkspaceKinds,
  type ProcessState,
  type RouteDirection,
  type RouteState,
  type SettingsFieldKind,
  type StopIntent,
  type WorkspaceKind,
} from "@otk/contract";

Deno.test("known contract values are nonempty and distinct, and types remain open", function testOpenValues() {
  const unknown = "example.future";
  const instanceStatus: InstanceStatus = unknown;
  const checkState: CheckState = unknown;
  const stopIntent: StopIntent = unknown;
  const failureOutcome: FailureOutcome = unknown;
  const failureCode: FailureCode = unknown;
  const processState: ProcessState = unknown;
  const routeDirection: RouteDirection = unknown;
  const routeState: RouteState = unknown;
  const homeShare: HomeShare = unknown;
  const workspaceKind: WorkspaceKind = unknown;
  const settingsFieldKind: SettingsFieldKind = unknown;
  for (
    const [name, known, value] of [
      ["instance status", knownInstanceStatuses, instanceStatus],
      ["check state", knownCheckStates, checkState],
      ["stop intent", knownStopIntents, stopIntent],
      ["failure outcome", knownFailureOutcomes, failureOutcome],
      ["failure code", knownFailureCodes, failureCode],
      ["process state", knownProcessStates, processState],
      ["route direction", knownRouteDirections, routeDirection],
      ["route state", knownRouteStates, routeState],
      ["home share", knownHomeShares, homeShare],
      ["workspace kind", knownWorkspaceKinds, workspaceKind],
    ] as const
  ) {
    assert(known.length > 0, name);
    assertEquals(new Set<string>(known).size, known.length, name);
    assertEquals(new Set<string>(known).has(value), false, name);
  }
  assertEquals(settingsFieldKind, unknown);
});
