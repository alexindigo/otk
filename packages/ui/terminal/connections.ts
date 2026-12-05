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
