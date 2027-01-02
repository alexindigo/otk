// SPDX-License-Identifier: LGPL-3.0-only
import "./ConnectionBadge.css" with { type: "text" };
import {
  equalRecordContent,
  SERVER_RELOAD,
  type SidecarState,
} from "@otk/client";
import { createMemo, Show } from "solid-js";
import { useCommandPorts } from "../keyboard/context.tsx";
import { useReloadPending } from "../state/reload.tsx";
import ConnectionLight from "./ConnectionLight.tsx";
import {
  connectionLabel,
  connectionState,
  serverReload,
} from "./connection-light.ts";
import ServerIdentity from "./ServerIdentity.tsx";
import ServerReloadAction from "./ServerReloadAction.tsx";
export default function ConnectionBadge(props: {
  sidecar: SidecarState;
  label?: boolean;
  onSettings?(): void;
}) {
  const { commands } = useCommandPorts();
  const reloadPending = useReloadPending();
  const identity = createMemo((previous?: { id: string; label: string }) => {
    const { id, label } = props.sidecar;
    return previous?.id === id && previous.label === label
      ? previous
      : { id, label };
  });
  const offered = createMemo((previous?: ReturnType<typeof serverReload>) => {
    const offer = commands.has(SERVER_RELOAD)
      ? serverReload(props.sidecar)
      : undefined;
    return equalRecordContent(previous, offer) ? previous : offer;
  });
  const collapsed = () => props.label === false;
  const reload = createMemo(() => {
    const { id, label } = identity();
    const control = commands.control(SERVER_RELOAD, { sidecarId: id }, {
      target: { sidecarId: id, label },
      active: () => !!offered(),
      shown: () => true,
      unshown: "The server action was not run.",
      recovery: "Check whether this server is available.",
    });
    // The offer's contextual help distinguishes checking from reloading.
    return { ...control, command: undefined };
  });
  const heading = () => (
    <ServerIdentity
      layout="subgrid"
      heading="span"
      class={props.onSettings
        ? "otk-connection-heading otk-server-status"
        : "otk-connection-heading"}
      labelClass="otk-connection-label"
      id={props.sidecar.id}
      description={connectionLabel(props.sidecar)}
      help={props.onSettings
        ? `${props.sidecar.label} connection - open server settings. ${
          connectionLabel(props.sidecar)
        }.`
        : undefined}
      onOpen={props.onSettings}
      leading={<ConnectionLight small connection={props.sidecar} />}
      label={collapsed() ? undefined : props.sidecar.label}
    />
  );
  return (
    <div
      class={["otk-connection", { "is-lamp-only": collapsed() }]}
      aria-live="polite"
    >
      <Show when={!collapsed() || !offered()}>{heading()}</Show>
      <Show when={offered()}>
        {(offer) => (
          <ServerReloadAction
            kind={offer().ready ? "reload" : "check"}
            face="icon"
            pending={offer().ready
              ? reloadPending()
              : props.sidecar.continuity?.outage?.check.kind === "checking"}
            class={[
              "otk-icon-button otk-connection-reload",
              collapsed() ? "otk-connection-color" : "",
              offer().ready ? "is-ready" : "",
            ].join(" ")}
            attributes={{
              "data-connection": collapsed() ? props.sidecar.id : undefined,
              "data-connection-state": collapsed()
                ? connectionState(props.sidecar)
                : undefined,
            }}
            label={offer().label}
            tooltip={offer().tooltip}
            action={reload()}
          />
        )}
      </Show>
    </div>
  );
}
