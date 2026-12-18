// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";

function healthProbeTurn(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 100));
}

/** Issue real health reads until history settles, even if there are no packets. */
export async function probeWarmHistory(ports: {
  probe(signal: AbortSignal): Promise<void>;
  slices(): number;
  done(): boolean;
  signal: AbortSignal;
  turn?: () => Promise<void>;
}): Promise<{ healthProbes: number; maxServingSlices: number }> {
  let healthProbes = 0, maxServingSlices = 0;
  do {
    ports.signal.throwIfAborted();
    const issued = ports.slices();
    await ports.probe(ports.signal);
    const crossed = ports.slices() - issued;
    assert(crossed <= 1, JSON.stringify({ phase: "warm", issued, crossed }));
    healthProbes++;
    maxServingSlices = Math.max(maxServingSlices, crossed);
    if (!ports.done()) await (ports.turn ?? healthProbeTurn)();
  } while (!ports.done());
  return { healthProbes, maxServingSlices };
}
