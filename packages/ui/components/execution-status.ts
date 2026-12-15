// SPDX-License-Identifier: LGPL-3.0-only
import { isDrainMissingModels } from "@otk/client";
import type {
  ContainerDrainSummary,
  ExecutionProfileStatus,
} from "@otk/protocol";

export type ExecutionDisplayStatus =
  | ExecutionProfileStatus
  | "ready"
  | "unavailable"
  | "drain-blocked";

export const executionStatuses = {
  "not-started": { word: "Not started", led: "disconnected" },
  stopped: { word: "Stopped", led: "disconnected" },
  starting: { word: "Starting...", led: "connecting", rail: "running" },
  running: { word: "Running", led: "connected" },
  reconnecting: { word: "Reconnecting...", led: "connecting", rail: "running" },
  stopping: {
    word: "Stopping...",
    led: "connecting",
    rail: "running",
    flow: "start",
  },
  "needs-recovery": { word: "Needs recovery", led: "error" },
  "drain-blocked": { word: "Blocked", led: "error" },
  error: { word: "Couldn't start", led: "error" },
  unavailable: { word: "Not available here", led: undefined },
  ready: { word: "Running", led: "connected", rail: "found" },
} as const satisfies Record<ExecutionDisplayStatus, {
  word: string;
  led: "disconnected" | "connecting" | "connected" | "error" | undefined;
  rail?: "running" | "found";
  flow?: "start";
}>;

export function effectiveExecutionStatus(
  status: ExecutionProfileStatus,
  drain?: ContainerDrainSummary,
): ExecutionDisplayStatus;
export function effectiveExecutionStatus(
  status: ExecutionProfileStatus | undefined,
  drain?: ContainerDrainSummary,
): ExecutionDisplayStatus | undefined;
export function effectiveExecutionStatus(
  status: ExecutionProfileStatus | undefined,
  drain?: ContainerDrainSummary,
): ExecutionDisplayStatus | undefined {
  return isDrainMissingModels(drain) ? "drain-blocked" : status;
}
