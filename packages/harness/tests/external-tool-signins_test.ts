// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  canLaunchSignIn,
  ExternalToolSignIns,
  raceAbort,
  shouldPublishCheckingOnRefresh,
} from "../external-tool-signins.ts";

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
  assertEquals(owner.snapshot("test")?.state, "signed-in");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");
  await refresh;
  assertEquals(owner.snapshot("test")?.state, "unavailable");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");
});

Deno.test("account identity changes notify without a state change and clear on sign-out", async () => {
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
  assertEquals(changes, 2);
  await owner.refresh("tool");
  assertEquals(changes, 2);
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
  assertEquals(changes, 1);
  await Promise.resolve();
  assertEquals(signals.length, 2);
  assertEquals(signals[1].aborted, false);

  owner.retire();
  assertEquals(signals[1].aborted, true);
  second.resolve("signed-out");
  await pendingSecond;
  assertEquals(changes, 1);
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
  const launched = owner.launch("test");
  assertEquals(launched?.argv, launch.argv);
  assertEquals(launched?.cwd, launch.cwd);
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
    const readback = abortWith === "caller" ? owner.refresh("test") : undefined;
    if (abortWith === "caller") caller.abort();
    else owner.retire();
    await settled;
    assertEquals(active.aborted, true);
    await readback;
    assertEquals(probes, abortWith === "caller" ? 1 : 0);
  });
}

for (const preAborted of [false, true]) {
  Deno.test(`sign-out with a ${preAborted ? "pre-aborted" : "cancelled"} signal rejects before a queued probe finishes`, async () => {
    const probe = Promise.withResolvers<"signed-out">();
    const controller = new AbortController();
    const reason = new Error("cancel sign-out");
    let signOutCalls = 0;
    const owner = new ExternalToolSignIns(
      [{
        id: "test",
        name: "Tool",
        description: "Uses this instance",
        probe: () => probe.promise,
        signOut: () => {
          signOutCalls++;
          return Promise.resolve();
        },
      }],
      () => 1,
      () => {},
    );
    const initial = owner.refresh("test");
    if (preAborted) controller.abort(reason);
    const logout = owner.signOut("test", controller.signal).catch(
      (error: unknown) => error,
    );
    if (!preAborted) controller.abort(reason);
    // Release the probe in the next task. Cancellation must win that ordering.
    const release = new Promise<void>((resolve) =>
      setTimeout(() => {
        probe.resolve("signed-out");
        resolve();
      }, 0)
    );
    const outcome = await Promise.race([logout, release]);
    await release;
    await initial;
    await logout;
    assertStrictEquals(outcome, reason);
    assertEquals(signOutCalls, 0);
  });
}

Deno.test("cancelled sign-out keeps launch gated until the readback finishes", async () => {
  const readback = Promise.withResolvers<"signed-out">();
  const readbackStarted = Promise.withResolvers<void>();
  const caller = new AbortController();
  let probes = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe() {
        if (++probes === 1) return Promise.resolve("signed-out");
        readbackStarted.resolve();
        return readback.promise;
      },
      signOut: () => Promise.resolve(),
      launch: () => ({ argv: ["fixture"], cwd: "/fixture" }),
    }],
    () => 1,
    () => {},
  );
  await owner.refresh("test");
  const logout = assertRejects(
    () => owner.signOut("test", caller.signal),
    DOMException,
  );
  await readbackStarted.promise;
  caller.abort();
  const refresh = owner.refresh("test");
  const release = new Promise<void>((resolve) =>
    setTimeout(() => {
      readback.resolve("signed-out");
      resolve();
    }, 0)
  );
  const outcome = await Promise.race([logout.then(() => "cancelled"), release]);
  const gated = owner.launch("test");
  await release;
  await logout;
  await refresh;
  assertEquals(outcome, "cancelled");
  assertEquals(gated, undefined);
  assertEquals(owner.launch("test")?.argv, ["fixture"]);
  assertEquals(probes, 2);
});

Deno.test("raceAbort preserves work values and rejection reasons", async () => {
  const signal = new AbortController().signal;
  assertEquals(
    await raceAbort(Promise.resolve("finished"), signal),
    "finished",
  );
  const failure = new Error("work failed");
  const rejected = await assertRejects(
    () => raceAbort(Promise.reject(failure), signal),
  );
  assertStrictEquals(rejected, failure);
});

Deno.test("raceAbort rejects pending and pre-aborted waits with the abort reason", async () => {
  const work = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error("cancel wait");
  const waiting = assertRejects(() =>
    raceAbort(work.promise, controller.signal)
  );
  controller.abort(reason);
  const preAborted = assertRejects(
    () => raceAbort(work.promise, controller.signal),
  );
  try {
    const [during, before] = await Promise.all([waiting, preAborted]);
    assertStrictEquals(during, reason);
    assertStrictEquals(before, reason);
  } finally {
    work.resolve();
  }
});

Deno.test("shouldPublishCheckingOnRefresh only publishes checking for unchecked or unavailable tools", () => {
  assertEquals(shouldPublishCheckingOnRefresh({ state: "checking" }), true);
  assertEquals(
    shouldPublishCheckingOnRefresh({ state: "unavailable", checkedAt: 1 }),
    true,
  );
  assertEquals(
    shouldPublishCheckingOnRefresh({ state: "signed-in", checkedAt: 1 }),
    false,
  );
  assertEquals(
    shouldPublishCheckingOnRefresh({ state: "signed-out", checkedAt: 1 }),
    false,
  );
  assertEquals(
    shouldPublishCheckingOnRefresh({ state: "checking", checkedAt: 1 }),
    false,
  );
});

Deno.test("canLaunchSignIn enforces settled signed-out state and excludes concurrent auth work", () => {
  assertEquals(canLaunchSignIn({ state: "signed-out" }), true);
  assertEquals(
    canLaunchSignIn({ state: "checking", lastGood: "signed-out" }),
    true,
  );
  assertEquals(canLaunchSignIn({ state: "signed-in" }), false);
  assertEquals(canLaunchSignIn({ state: "unavailable" }), false);
  assertEquals(
    canLaunchSignIn({ state: "checking", lastGood: "signed-in" }),
    false,
  );
  assertEquals(canLaunchSignIn({ state: "checking" }), false);
  assertEquals(
    canLaunchSignIn({ state: "signed-out", signingIn: true }),
    false,
  );
  assertEquals(
    canLaunchSignIn({ state: "signed-out", signingOut: Promise.resolve() }),
    false,
  );
});

Deno.test("background refresh preserves settled state and skips changed when outcome is unchanged", async () => {
  let state: "signed-in" | "signed-out" = "signed-out";
  let changes = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe: () => Promise.resolve(state),
    }],
    () => 1,
    () => {
      changes++;
    },
  );
  await owner.refresh("test");
  assertEquals(owner.snapshot("test")?.state, "signed-out");
  assertEquals(changes, 1);

  const stable = owner.refresh("test");
  assertEquals(owner.snapshot("test")?.state, "signed-out");
  assertEquals(changes, 1);
  await stable;
  assertEquals(owner.snapshot("test")?.state, "signed-out");
  assertEquals(changes, 1);

  state = "signed-in";
  await owner.refresh("test");
  assertEquals(owner.snapshot("test")?.state, "signed-in");
  assertEquals(changes, 2);
});

Deno.test("verify drains pre-exit in-flight probes and runs a fresh post-exit probe", async () => {
  const stale = Promise.withResolvers<"signed-out">();
  let calls = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe() {
        calls++;
        return calls === 1 ? stale.promise : Promise.resolve("signed-in");
      },
    }],
    () => 1,
    () => {},
  );
  const initial = owner.refresh("test");
  await Promise.resolve();
  assertEquals(calls, 1);
  const verified = owner.verify("test");
  await Promise.resolve();
  // Must not start the fresh probe until the pre-exit probe drains.
  assertEquals(calls, 1);
  stale.resolve("signed-out");
  await initial;
  assertEquals(await verified, "signed-in");
  assertEquals(calls, 2);
  assertEquals(owner.snapshot("test")?.state, "signed-in");
});

Deno.test("cancelled verify returns unavailable without cancelling an in-flight refresh", async () => {
  const probe = Promise.withResolvers<"signed-in">();
  const started = Promise.withResolvers<AbortSignal>();
  const caller = new AbortController();
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe(signal) {
        started.resolve(signal);
        return probe.promise;
      },
    }],
    () => 1,
    () => {},
  );
  const refresh = owner.refresh("test");
  const probeSignal = await started.promise;
  const verified = owner.verify("test", caller.signal);
  caller.abort();
  try {
    assertEquals(await verified, "unavailable");
    assertEquals(probeSignal.aborted, false);
  } finally {
    probe.resolve("signed-in");
    await refresh;
  }
  assertEquals(owner.snapshot("test")?.state, "signed-in");
});

Deno.test("hung probe times out to unavailable while preserving lastGood", async () => {
  let attempt = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe(signal) {
        attempt++;
        if (attempt === 1) return Promise.resolve("signed-in");
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
    }],
    () => 1,
    () => {},
    50,
  );
  await owner.refresh("test");
  assertEquals(owner.snapshot("test")?.state, "signed-in");
  await owner.refresh("test");
  assertEquals(owner.snapshot("test")?.state, "unavailable");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");
});

Deno.test("launch reserves signingIn per tool, blocks concurrent launch and signOut, and rolls back on arm failure", async () => {
  let armShouldFail = false;
  let closed = 0;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe: () => Promise.resolve("signed-out"),
      signOut: () => Promise.resolve(),
      launch: () => ({
        argv: ["fixture"] as const,
        cwd: "/fixture",
        arm() {
          if (armShouldFail) return Promise.reject(new Error("arm failed"));
          return Promise.resolve();
        },
        close() {
          closed++;
          return Promise.resolve();
        },
      }),
    }],
    () => 1,
    () => {},
  );
  await owner.refresh("test");

  armShouldFail = true;
  const failedLaunch = owner.launch("test");
  assertEquals(failedLaunch?.argv, ["fixture"]);
  await assertRejects(() => failedLaunch!.arm!(), Error, "arm failed");
  // Rollback allows immediate retry.
  armShouldFail = false;
  const active = owner.launch("test");
  await active!.arm!();
  assertEquals(owner.launch("test"), undefined);
  await assertRejects(
    () => owner.signOut("test"),
    Error,
    "Finish or cancel the active sign-in before signing out.",
  );

  // Idempotent close releases reservation once.
  await active!.close!();
  await active!.close!();
  assertEquals(closed, 1);
  assertEquals(owner.launch("test")?.argv, ["fixture"]);
});

Deno.test("recognizer exposes optional tool prompt recognizer and undefined for unknown tools", () => {
  const recognizer = () => ({ kind: "starting" as const });
  const owner = new ExternalToolSignIns(
    [
      {
        id: "guided-tool",
        name: "Guided",
        description: "Guided tool",
        probe: () => Promise.resolve("signed-out"),
        recognize: recognizer,
      },
      {
        id: "plain-tool",
        name: "Plain",
        description: "Plain tool",
        probe: () => Promise.resolve("signed-out"),
      },
    ],
    () => 1,
    () => {},
  );
  assertEquals(owner.recognizer("guided-tool"), recognizer);
  assertEquals(owner.recognizer("plain-tool"), undefined);
  assertEquals(owner.recognizer("missing"), undefined);
});
