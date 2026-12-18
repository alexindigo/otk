// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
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

Deno.test("sign-out waits for a stale probe and publishes fresh evidence before launch", async () => {
  const stale = Promise.withResolvers<"signed-in">();
  const fresh = Promise.withResolvers<void>();
  const refreshing = Promise.withResolvers<void>();
  const changes: string[] = [];
  let authenticated = true;
  let probes = 0;
  const launch = { argv: ["fixture"] as const, cwd: "/fixture" };
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe: async () => {
        if (++probes === 1) return await stale.promise;
        refreshing.resolve();
        await fresh.promise;
        return authenticated ? "signed-in" : "signed-out";
      },
      signOut: () => {
        authenticated = false;
        return Promise.resolve();
      },
      launch: () => launch,
    }],
    () => 1,
    () => changes.push(owner.snapshot("test")!.state),
  );
  assertEquals(owner.snapshot("test")?.signOut, true);
  let complete = false;
  const logout = owner.signOut("test").then(() => complete = true);
  await Promise.resolve();
  assertEquals(authenticated, true);
  assertEquals(owner.launch("test"), undefined);
  stale.resolve("signed-in");
  await refreshing.promise;
  assertEquals(authenticated, false);
  const concurrent = owner.refresh("test");
  assertEquals(complete, false);
  assertEquals(owner.launch("test"), undefined);
  fresh.resolve();
  await logout;
  await concurrent;
  assertEquals(probes, 2);
  assertEquals(changes.at(-1), "signed-out");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-out");
  assertEquals(owner.launch("test"), launch);
});

Deno.test("a failed sign-out still refreshes and an unsupported tool cannot sign out", async () => {
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      async probe() {
        return await Promise.resolve("signed-out");
      },
      signOut: () => Promise.reject(new Error("logout failed")),
    }],
    () => 1,
    () => {},
  );
  await assertRejects(() => owner.signOut("test"), Error, "logout failed");
  assertEquals(owner.snapshot("test")?.state, "signed-out");
  await assertRejects(() => owner.signOut("unknown"), Error, "cannot sign out");
});

for (const abortWith of ["caller", "retirement"] as const) {
  Deno.test(`sign-out observes ${abortWith} cancellation and refreshes only the current owner`, async () => {
    const caller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    let probes = 0;
    const owner = new ExternalToolSignIns(
      [{
        id: "test",
        name: "Tool",
        description: "Uses this instance",
        probe() {
          probes++;
          return Promise.resolve("signed-in");
        },
        signOut(active) {
          return new Promise((_, reject) => {
            active.addEventListener("abort", () => reject(active.reason), {
              once: true,
            });
            started.resolve(active);
          });
        },
      }],
      () => 1,
      () => {},
    );
    const settled = assertRejects(
      () => owner.signOut("test", caller.signal),
      DOMException,
    );
    const active = await started.promise;
    if (abortWith === "caller") caller.abort();
    else owner.retire();
    await settled;
    assertEquals(active.aborted, true);
    assertEquals(probes, abortWith === "caller" ? 1 : 0);
  });
}
