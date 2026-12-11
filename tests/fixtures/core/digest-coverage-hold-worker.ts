// SPDX-License-Identifier: LGPL-3.0-only
import type { ToWorker } from "../../../core/digest/protocol.ts";
import { OpencodeV1DigestSink } from "@otk/harness-opencode-v1";

async function installCoverageHold() {
  const params = new URL(import.meta.url).searchParams;
  const owner = params.get("owner");
  const sessionID = params.get("sessionID");
  const pending: MessageEvent<ToWorker>[] = [];
  function bufferDuringImport(event: MessageEvent<ToWorker>) {
    event.stopImmediatePropagation();
    pending.push(event);
  }

  globalThis.addEventListener("message", bufferDuringImport);
  await import("../../../core/digest/worker.ts");
  globalThis.removeEventListener("message", bufferDuringImport);
  const receiveWorker: (event: MessageEvent<ToWorker>) => void = globalThis
    .onmessage!;
  let heldScope: MessageEvent<ToWorker> | undefined;
  function receive(event: MessageEvent<ToWorker>) {
    const { data } = event;
    if (data.t === "scope" && data.owner === owner && data.pendingPage) {
      heldScope = event;
    }
    receiveWorker(event);
  }

  const cover = OpencodeV1DigestSink.prototype.coverTranscript;
  OpencodeV1DigestSink.prototype.coverTranscript = function coverWithHold(
    this: OpencodeV1DigestSink,
    ...args: Parameters<typeof cover>
  ) {
    if (args[0] === sessionID) {
      if (!heldScope) throw new Error("Coverage entered without a scope hold");
      // Already admitted: replay the original scope synchronously, before any
      // source read or yield, so no new optional batch can start alongside it.
      receiveWorker(heldScope);
    }
    return cover.apply(this, args);
  };
  globalThis.onmessage = receive;
  for (const event of pending) receive(event);
}

await installCoverageHold();
