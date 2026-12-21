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
import {
  bindTerminalLinkTarget,
  createTerminalRenderer,
  type TerminalRenderer,
} from "./adapter.ts";
import type { TerminalAttachment, TerminalMeta } from "@otk/client";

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

export type SignInTerminalState =
  | { kind: "connecting" }
  | { kind: "ready" }
  | { kind: "disconnected" }
  | { kind: "exited"; exitCode: number | null }
  | { kind: "unavailable" };

export function nextSignInTerminalState(
  current: SignInTerminalState,
  change: TerminalMeta,
): SignInTerminalState {
  if (current.kind === "exited" || current.kind === "unavailable") {
    return current;
  }
  if (change.status === "exited" || change.exited !== undefined) {
    return { kind: "exited", exitCode: change.exited ?? null };
  }
  if (change.connected === true) return { kind: "ready" };
  if (change.connected === false && current.kind === "ready") {
    return { kind: "disconnected" };
  }
  return current;
}

export function mountSignInTerminal(
  connection: SidecarConnection,
  theme: ThemeEngine,
  terminal: SignInTerminal,
  element: HTMLElement,
  onState: (state: SignInTerminalState) => void,
  makeRenderer = createTerminalRenderer,
): () => void {
  let alive = true;
  let renderer: TerminalRenderer | undefined;
  let attached: TerminalAttachment | undefined;
  let size: [number, number] | undefined;
  let state: SignInTerminalState = { kind: "connecting" };
  let focused = false;
  function publish(next: SignInTerminalState) {
    if (
      !alive ||
      (next.kind === state.kind &&
        (next.kind !== "exited" ||
          (state.kind === "exited" && next.exitCode === state.exitCode)))
    ) return;
    state = next;
    onState(next);
  }
  function resize(cols: number, rows: number) {
    size = [cols, rows];
    attached?.resize(cols, rows);
  }
  function meta(change: TerminalMeta) {
    const next = nextSignInTerminalState(state, change);
    publish(next);
    if (next.kind === "ready" && !focused) {
      focused = true;
      renderer?.focus();
    }
  }
  function updateTheme() {
    renderer?.theme(theme.snapshot().colors);
  }
  const stop = theme.subscribe(updateTheme);
  const links = bindTerminalLinkTarget(
    element,
    (x, y) => renderer?.linkAt(x, y),
  );
  void makeRenderer(element, {
    colors: theme.snapshot().colors,
    input: (bytes) => attached?.input(bytes),
    resize,
    selection() {},
    meta,
    activateLink: links.activate,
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
    publish({ kind: "unavailable" });
  });
  return function unmount() {
    alive = false;
    links.release();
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
