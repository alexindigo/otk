// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "./request-metadata.ts";

export type TerminalTarget = "host" | "container";

export interface SignInTerminalLaunch {
  argv: readonly [string, ...string[]];
  cwd: string;
  arm?(): Promise<void>;
  close?(): Promise<void>;
}

export interface SignInTerminal {
  id: string;
  instance: string;
  token: string;
}
export type ContainerTerminalStatus = { available: true } | {
  available: false;
  reason: string;
};

export interface ContainerTerminalCapability {
  status(): ContainerTerminalStatus;
  launch(directory: string, term: string):
    | { argv: readonly [string, ...string[]] }
    | { reason: string };
}

export interface TerminalCapabilities {
  containerTerminal: ContainerTerminalCapability;
}

export interface TerminalInfo {
  target?: TerminalTarget;
  /** Absent on PTYs created before instance ownership was recorded. */
  instance?: string;
  checkout?: string;
  ownerSessionID?: string;
  id: string;
  title: string;
  foreground: string | null;
  cols: number;
  rows: number;
  status: "running" | "exited";
  exitCode: number | null;
  startedAt: number;
}
export const terminalRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "terminal.list": { kind: "read", pending: "Loading terminals" },
  "terminal.create": {
    kind: "mutation",
    pending: "Creating terminal",
    choiceCustody: true,
  },
  "terminal.close": {
    kind: "mutation",
    pending: "Closing terminal",
    choiceCustody: true,
  },
};

export interface TerminalRpcMethods {
  "terminal.list": { params: { sessionID: string }; result: TerminalInfo[] };
  "terminal.create": {
    params: {
      sessionID: string;
      cols: number;
      rows: number;
      target?: TerminalTarget;
    };
    result: TerminalInfo;
  };
  "terminal.close": {
    params: { sessionID: string; terminalID: string };
    result: null;
  };
}
export interface TerminalRequestReceipts {
  "terminal-created": { id: string; checkout?: string; instance?: string };
  "terminal-closed": { completed: true };
}
