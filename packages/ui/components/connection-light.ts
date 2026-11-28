// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ConnectionInput,
  type Feedback,
  LOCAL_SIDECAR,
  SERVER_RELOAD_LABEL,
  serverProblem,
} from "@otk/client";

export {
  type ConnectionInput,
  type ConnectionLightState,
  connectionState,
} from "@otk/client";
export const CONNECTION_STATES = {
  updated: { label: "OTK was updated", shape: "retry" },
  connected: { label: "Connected", shape: "check" },
  connecting: { label: "Connecting", shape: "loading" },
  reconnecting: { label: "Reconnecting", shape: "retry" },
  disconnected: { label: "Disconnected", shape: "circle" },
  error: { label: "Connection error", shape: "cross" },
} as const;
export function connectionLabel(connection?: ConnectionInput): string {
  return connection
    ? `${connection.label}: ${connection.status}; agent service ${connection.harness}`
    : CONNECTION_STATES.disconnected.label;
}
/** Present the connection owner's state, never invent another retry lifetime. */
export function connectionFeedback(
  connection: ConnectionInput & { id?: string },
  reload?: () => void,
): Feedback | undefined {
  const problem = serverProblem(
    connection.continuity,
    connection.id === LOCAL_SIDECAR || !connection.id
      ? "OTK"
      : connection.label,
  );
  if (problem) {
    return {
      kind: "info",
      text: problem.outage && problem.outage.check.kind !== "back"
        ? "Checking connection..."
        : "Reload available",
      action: reload && { label: SERVER_RELOAD_LABEL, run: reload },
    };
  }
  if (
    connection.status === "client outdated" ||
    connection.status === "protocol mismatch"
  ) {
    return { kind: "info", text: "OTK was updated" };
  }
  if (connection.error) {
    return { kind: "info", text: "Connection unavailable" };
  }
  if (connection.status === "reconnecting") {
    return { kind: "info", text: "Reconnecting to OTK..." };
  }
  if (connection.harness === "reconnecting") {
    return { kind: "info", text: "Reconnecting to the agent service..." };
  }
}
