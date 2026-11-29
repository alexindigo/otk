// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ConnectionInput,
  LOCAL_SIDECAR,
  SERVER_RELOAD_LABEL,
  serverProblem,
  unavailableHarnesses,
} from "@otk/client";

export {
  type ConnectionInput,
  type ConnectionLightState,
  connectionState,
} from "@otk/client";
export const CONNECTION_STATES = {
  updated: { label: "OTK was updated", shape: "reload" },
  connected: { label: "Connected", shape: "check" },
  reachable: { label: "Server reachable", shape: "half-disc" },
  connecting: { label: "Connecting", shape: "loading" },
  reconnecting: { label: "Reconnecting", shape: "retry" },
  disconnected: { label: "Disconnected", shape: "circle" },
  error: { label: "Connection error", shape: "cross" },
} as const;
export function connectionLabel(connection?: ConnectionInput): string {
  return connection
    ? `${connection.label}: ${connection.status}; ${
      unavailableHarnesses(connection) || `agent service ${connection.harness}`
    }`
    : CONNECTION_STATES.disconnected.label;
}
/** Present the connection owner's offer, not an independent reload verdict. */
export function serverReload(connection: ConnectionInput & { id?: string }) {
  const problem = serverProblem(
    connection.continuity,
    connection.id === LOCAL_SIDECAR || !connection.id
      ? "OTK"
      : connection.label,
  );
  if (!problem) return;
  const check = problem.outage?.check;
  const ready = !check || check.kind === "back";
  return {
    ready,
    label: ready ? SERVER_RELOAD_LABEL : "Check now",
    tooltip: ready
      ? `${problem.title} - reload this page. Your drafts stay.`
      : `${problem.title} - check now.`,
  };
}
