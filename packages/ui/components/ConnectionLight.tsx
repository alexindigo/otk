// SPDX-License-Identifier: LGPL-3.0-only
import "./ConnectionLight.css" with { type: "text" };
import StateShape from "./StateShape.tsx";
import {
  CONNECTION_STATES,
  type ConnectionInput,
  connectionLabel,
  type ConnectionLightState,
  connectionState,
} from "./connection-light.ts";

/** Connection health is independent of session completion/attention semantics. */
export default function ConnectionLight(
  props: { small?: boolean; connection: ConnectionInput },
): import("solid-js").Element {
  const state = () => connectionState(props.connection);
  return (
    <ConnectionMark
      state={state()}
      label={`${CONNECTION_STATES[state()].label}. ${
        connectionLabel(props.connection)
      }`}
      small={props.small}
    />
  );
}

/** The execution owner has a status without an OTK transport connection. */
export function ExecutionLed(
  props: {
    state: "connected" | "connecting" | "disconnected" | "error";
    tiny?: boolean;
  },
) {
  return (
    <ConnectionMark
      state={props.state}
      label={CONNECTION_STATES[props.state].label}
      small
      tiny={props.tiny}
    />
  );
}

function ConnectionMark(
  props: {
    state: ConnectionLightState;
    label: string;
    small?: boolean;
    tiny?: boolean;
  },
) {
  return (
    <span
      class="otk-connection-light otk-connection-color"
      data-connection-state={props.state}
      data-small={props.small || undefined}
      data-tiny={props.tiny || undefined}
      role="img"
      aria-label={props.label}
      title={props.label}
    >
      <span class="otk-connection-dot" aria-hidden="true" />
      <StateShape
        class="otk-connection-shape"
        kind={CONNECTION_STATES[props.state].shape}
      />
    </span>
  );
}
