// SPDX-License-Identifier: LGPL-3.0-only
import { hasAdbControlCharacters } from "./config.ts";

export interface AdbForwardRequest {
  readonly operation: "forward" | "remove";
  readonly local: string;
  readonly remote?: string;
  readonly noRebind: boolean;
}

function tcpEndpoint(port: string): string | undefined {
  const number = Number(port);
  return Number.isInteger(number) && number >= 0 && number <= 65535
    ? `tcp:${number}`
    : undefined;
}

/** Device services only, never host smart-socket commands or reverse tunnels. */
export function isAdbForwardRemote(remote: string): boolean {
  if (
    !remote || hasAdbControlCharacters(remote) ||
    /^(?:host|reverse)/i.test(remote)
  ) return false;
  if (/^tcp:\d+$/.test(remote)) {
    return tcpEndpoint(remote.slice(4)) !== undefined;
  }
  if (
    /^(?:local|localabstract|localreserved|localfilesystem):.+$/.test(remote)
  ) return true;
  if (/^jdwp:\d+$/.test(remote)) {
    return Number.isSafeInteger(Number(remote.slice(5)));
  }
  if (/^dev(?:-raw)?:.+$/.test(remote)) return true;
  const vsock = /^vsock:(\d+):(\d+)$/.exec(remote);
  return !!vsock &&
    vsock.slice(1).every((value) => Number(value) <= 0xffffffff);
}

export function parseAdbForwardRequest(
  subcommand: string,
): AdbForwardRequest | undefined {
  if (hasAdbControlCharacters(subcommand)) return undefined;
  const forward = /^forward:(norebind:)?tcp:(\d+);(.+)$/.exec(subcommand);
  if (forward) {
    const local = tcpEndpoint(forward[2]);
    return local && isAdbForwardRemote(forward[3])
      ? {
        operation: "forward",
        local,
        remote: forward[3],
        noRebind: !!forward[1],
      }
      : undefined;
  }
  const remove = /^killforward:tcp:(\d+)$/.exec(subcommand);
  const local = remove && tcpEndpoint(remove[1]);
  return local ? { operation: "remove", local, noRebind: false } : undefined;
}
