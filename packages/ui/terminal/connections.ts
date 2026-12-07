// SPDX-License-Identifier: LGPL-3.0-only
import {
  releaseTerminalBoxes,
  SessionTerminals,
  type SidecarConnection,
  terminalBoxFor,
  terminalIntentCustody,
  TerminalSocket,
} from "@otk/client";
import type { SessionPorts } from "../registries/session.tsx";
import type { ComposerDockHost } from "../registries/shell.ts";
import { solidState } from "../state/binding.ts";
import type { SignInTerminal } from "@otk/protocol";
import type { ThemeEngine } from "../theme/engine.ts";
import { createTerminalRenderer, type TerminalRenderer } from "./adapter.ts";
import type { TerminalAttachment } from "@otk/client";
import { bindContextTarget } from "../components/context-target.ts";
import { linkContextAt } from "../features/link-target.ts";

export function sessionTerminalTarget(
  session: Pick<SessionPorts, "sessionID">,
  shell: ComposerDockHost,
) {
  const selected = shell.selection();
  if (!selected) return;
  const { sidecarId } = selected;
  const sessionID = session.sessionID();
  const connection = shell.connection(sidecarId);
  return {
    sidecarId,
    sessionID,
    connection,
    box: terminalBoxFor(connection, sessionID, solidState),
  };
}

const sockets = new WeakMap<SidecarConnection, TerminalSocket>();
const sessions = new WeakMap<
  SidecarConnection,
  Map<string, SessionTerminals>
>();

export function terminalSessionFor(
  connection: SidecarConnection,
  sessionID: string,
  operations?: ConstructorParameters<typeof SessionTerminals>[4],
): SessionTerminals {
  let owners = sessions.get(connection);
  if (!owners) sessions.set(connection, owners = new Map());
  const key = JSON.stringify([connection.principal, sessionID]);
  let owner = owners.get(key);
  if (!owner) {
    owners.set(
      key,
      owner = new SessionTerminals(
        terminalSocketFor(connection),
        connection,
        sessionID,
        solidState,
        operations,
        terminalIntentCustody(connection, sessionID),
      ),
    );
  }
  return owner;
}

export function terminalSocketFor(
  connection: SidecarConnection,
): TerminalSocket {
  let socket = sockets.get(connection);
  if (!socket) sockets.set(connection, socket = new TerminalSocket(connection));
  return socket;
}

export function mountSignInTerminal(
  connection: SidecarConnection,
  theme: ThemeEngine,
  terminal: SignInTerminal,
  element: HTMLElement,
  unavailable: () => void,
  makeRenderer = createTerminalRenderer,
): () => void {
  let alive = true;
  let renderer: TerminalRenderer | undefined;
  let attached: TerminalAttachment | undefined;
  let size: [number, number] | undefined;
  function resize(cols: number, rows: number) {
    size = [cols, rows];
    attached?.resize(cols, rows);
  }
  function meta(change: import("@otk/client").TerminalMeta) {
    if (change.connected) renderer?.focus();
  }
  function updateTheme() {
    renderer?.theme(theme.snapshot().colors);
  }
  const stop = theme.subscribe(updateTheme);
  const releaseContext = bindContextTarget(element, function signInLink(point) {
    return linkContextAt((x, y) => renderer?.linkAt(x, y), point);
  });
  void makeRenderer(element, {
    colors: theme.snapshot().colors,
    input: (bytes) => attached?.input(bytes),
    resize,
    selection() {},
    meta,
  }).then(function ready(value) {
    if (!alive) return value.dispose();
    renderer = value;
    updateTheme();
    attached = terminalSocketFor(connection).attach(
      terminal,
      terminal.id,
      value.sink,
    );
    if (size) attached.resize(...size);
    value.visible(true);
  }).catch(function fail() {
    if (alive) unavailable();
  });
  return function unmount() {
    alive = false;
    releaseContext();
    stop();
    attached?.close();
    renderer?.dispose();
  };
}

/** Shell connection ownership, independent of the mounted panel's lifetime. */
export function createTerminalConnectionOwner() {
  let connections = new Set<SidecarConnection>();
  const release = (connection: SidecarConnection) => {
    for (const owner of sessions.get(connection)?.values() ?? []) {
      owner.dispose();
    }
    sessions.delete(connection);
    sockets.get(connection)?.stop();
    sockets.delete(connection);
    releaseTerminalBoxes(connection);
  };
  return {
    update(next: SidecarConnection[]) {
      const retained = new Set(next);
      for (const connection of connections) {
        if (!retained.has(connection)) release(connection);
      }
      connections = retained;
    },
    stop() {
      for (const connection of connections) release(connection);
      connections.clear();
    },
  };
}
