// SPDX-License-Identifier: LGPL-3.0-only
export interface PeerStream {
  /** Carrier EOF, even when the protocol reader is awaiting enrollment. */
  readonly closed: AbortSignal;
  /** One reader per stream. EOF means the link is no longer usable. */
  receive(): Promise<string | undefined>;
  send(message: string): void;
  close(): void;
}

export interface PeerTransport {
  dial(address: string, signal: AbortSignal): Promise<PeerStream>;
  /** Listen until the returned function revokes new stream admission. */
  accept(handler: (stream: PeerStream) => void): () => void;
}

export function peerAddress(input: string): string {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/i.exec(input.trim());
  if (!match || !Number(match[2]) || Number(match[2]) > 65535) {
    throw new Error("Expected a peer host:port");
  }
  const url = new URL(`ws://${match[1]}:${match[2]}`);
  return `${url.hostname}:${Number(match[2])}`;
}
