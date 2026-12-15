// SPDX-License-Identifier: LGPL-3.0-only
import type { StorageProbe } from "@otk/protocol";

export function reloadOutboxProbeIndex(
  frame: { t: string },
  request: { method?: string; params?: Record<string, unknown> } | undefined,
  sessionID: string,
  messageID: string | undefined,
): number {
  if (
    frame.t !== "request.result" || request?.method !== "storage.reconcile" ||
    messageID === undefined
  ) return -1;
  const probes = request.params?.probes as StorageProbe[] | undefined;
  return probes?.findIndex((probe) =>
    probe.kind === "outbox" && probe.sessionID === sessionID &&
    probe.messageID === messageID
  ) ?? -1;
}
