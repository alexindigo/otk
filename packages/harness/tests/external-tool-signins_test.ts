// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ExternalToolSignIns } from "../external-tool-signins.ts";

Deno.test("tool snapshots do not join probes and reject a retired result", async () => {
  const firstStarted = Promise.withResolvers<void>();
  const first = Promise.withResolvers<"signed-in">();
  const second = Promise.withResolvers<"signed-out">();
  let calls = 0;
  let generation = 1;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe() {
        if (++calls !== 1) return second.promise;
        firstStarted.resolve();
        return first.promise;
      },
    }],
    () => generation,
    () => {},
  );
  assertEquals(owner.snapshot("test")?.state, "checking");
  const a = owner.refresh("test");
  assertEquals(owner.refresh("test"), a);
  await firstStarted.promise;
  generation++;
  const b = owner.refresh("test");
  first.resolve("signed-in");
  await a;
  assertEquals(owner.snapshot("test")?.state, "checking");
  second.resolve("signed-out");
  await b;
  assertEquals(owner.snapshot("test")?.state, "signed-out");
});

Deno.test("external tool remembers last-good after a failed refresh", async () => {
  let pass = true;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe: () =>
        pass ? Promise.resolve("signed-in") : Promise.reject("offline"),
    }],
    () => 1,
    () => {},
  );
  await owner.refresh("test");
  pass = false;
  const refresh = owner.refresh("test");
  assertEquals(owner.snapshot("test")?.state, "checking");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");
  await refresh;
  assertEquals(owner.snapshot("test")?.state, "unavailable");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");
});

Deno.test("external tool probes are non-blocking, notify on completion, and cancel on retire", async () => {
  const first = Promise.withResolvers<"signed-in">();
  const second = Promise.withResolvers<"signed-out">();
  const signals: AbortSignal[] = [];
  let changes = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      standalone: true,
      probe(signal) {
        signals.push(signal);
        return signals.length === 1 ? first.promise : second.promise;
      },
    }],
    () => 1,
    () => {
      changes++;
    },
  );

  const initial = owner.list();
  assertEquals(initial.length, 1);
  assertEquals(initial[0].source.state, "checking");
  assertEquals(changes, 0);

  const pendingFirst = owner.refresh("test");
  await Promise.resolve();
  assertEquals(signals.length, 1);
  assertEquals(signals[0].aborted, false);
  assertEquals(owner.snapshot("test")?.state, "checking");

  first.resolve("signed-in");
  await pendingFirst;
  assertEquals(changes, 1);
  assertEquals(owner.snapshot("test")?.state, "signed-in");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");

  const pendingSecond = owner.refresh("test");
  assertEquals(changes, 2);
  await Promise.resolve();
  assertEquals(signals.length, 2);
  assertEquals(signals[1].aborted, false);

  owner.retire();
  assertEquals(signals[1].aborted, true);
  second.resolve("signed-out");
  await pendingSecond;
  assertEquals(changes, 2);
});

Deno.test("a stalled credential probe settles unavailable and permits another refresh", async () => {
  const originalTimeout = AbortSignal.timeout;
  const deadline = new AbortController();
  const pending = Promise.withResolvers<"signed-out">();
  const timeouts: number[] = [];
  let signal: AbortSignal | undefined;
  let probes = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe(active) {
        signal = active;
        return ++probes === 1 ? pending.promise : Promise.resolve("signed-out");
      },
    }],
    () => 1,
    () => {},
  );
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return timeouts.length === 1 ? deadline.signal : originalTimeout(ms);
  };
  try {
    const refresh = owner.refresh("test");
    await Promise.resolve();
    assertEquals(owner.snapshot("test")?.state, "checking");
    assertEquals(timeouts, [15_000]);
    deadline.abort(new DOMException("Probe timed out", "TimeoutError"));
    await refresh;
    assertEquals(signal?.aborted, true);
    assertEquals(owner.snapshot("test")?.state, "unavailable");
    assertEquals(owner.snapshot("test")?.lastGood, undefined);
    await owner.refresh("test");
    assertEquals(owner.snapshot("test")?.state, "signed-out");
  } finally {
    AbortSignal.timeout = originalTimeout;
    pending.resolve("signed-out");
    owner.retire();
  }
});
