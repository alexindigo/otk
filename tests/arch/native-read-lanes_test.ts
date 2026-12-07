// SPDX-License-Identifier: LGPL-3.0-only
import {
  NativeReadiness,
  type NativeReadLane,
  ReadAdmission,
} from "@otk/harness";
import type { Client } from "../../packages/harness-opencode-v1/client.ts";
import type { V2Client } from "../../packages/harness-opencode-v2-server/client.ts";

function readLaneContract(v1: Client, v2: V2Client, signal: AbortSignal) {
  const gate = new ReadAdmission();
  const readiness = new NativeReadiness((ready) => ready);
  const work = () => Promise.resolve();
  const foreground: NativeReadLane = "interactive";
  void gate.acquire(signal, true, undefined, foreground);
  void readiness.run(signal, work, foreground);
  void v1.request("/global/health", { lane: foreground });
  void v1.json("/global/health", { lane: foreground });
  void v2.read(work, signal, foreground);

  // @ts-expect-error No default lane at the shared admission boundary.
  void gate.acquire(signal, true);
  // @ts-expect-error Readiness requires the same declaration.
  void readiness.run(signal, work);
  // @ts-expect-error The V1 finite request cannot omit its lane.
  void v1.request("/global/health", { signal });
  // @ts-expect-error Neither can its JSON wrapper.
  void v1.json("/global/health", { signal });
  // @ts-expect-error The V2 SDK wrapper cannot omit its lane.
  void v2.read(work, signal);
}

Deno.test("the compiler rejects implicit lanes at all native read boundaries", () => {
  // Checked by `deno check`; don't dispatch any of the deliberately invalid reads.
  void readLaneContract;
});
