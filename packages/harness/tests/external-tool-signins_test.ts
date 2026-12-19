// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ExternalToolSignIns } from "../external-tool-signins.ts";

Deno.test("tool snapshots do not join probes and reject a retired result", async () => {
  const first = Promise.withResolvers<"signed-in">();
  const second = Promise.withResolvers<"signed-out">();
  let calls = 0;
  let generation = 1;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe: () => ++calls === 1 ? first.promise : second.promise,
    }],
    () => generation,
    () => {},
  );
  assertEquals(owner.snapshot("test")?.state, "checking");
  const a = owner.refresh("test");
  assertEquals(owner.refresh("test"), a);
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

Deno.test("account identity changes publish on refresh and clear on sign-out", async () => {
  let probe: Awaited<
    ReturnType<
      import("../external-tool-signins.ts").ExternalToolRegistration["probe"]
    >
  > = { state: "signed-in", account: { email: " first@example.test " } };
  let changes = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "tool",
      name: "Tool",
      description: "Uses this instance",
      probe: () => Promise.resolve(probe),
    }],
    () => 1,
    () => changes++,
  );
  await owner.refresh("tool");
  assertEquals(owner.snapshot("tool")?.account, {
    email: "first@example.test",
  });
  probe = { state: "signed-in", account: { email: "second@example.test" } };
  await owner.refresh("tool");
  assertEquals(changes, 3);
  assertEquals(owner.snapshot("tool")?.account, {
    email: "second@example.test",
  });
  probe = "unavailable";
  await owner.refresh("tool");
  assertEquals(owner.snapshot("tool")?.account, {
    email: "second@example.test",
  });
  probe = "signed-out";
  await owner.refresh("tool");
  assertEquals(owner.snapshot("tool")?.account, undefined);
});

Deno.test("external tool probes are non-blocking, notify on completion, and cancel only on retire", async () => {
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
