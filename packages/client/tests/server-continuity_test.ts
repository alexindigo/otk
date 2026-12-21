// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  autoUpgradeKey,
  claimUpgrade,
  graceElapsed,
  lost,
  outdated,
  reached,
  refused,
  type ServerContinuity,
  upgradeSpent,
  welcomed,
} from "../server-continuity.ts";

Deno.test("one outage survives retries, escalates once and is cleared by reachability", () => {
  const away = lost({ kind: "live" }, 10);
  assertEquals(away, { kind: "away", since: 10 });
  assertStrictEquals(lost(away, 99), away);
  const offline = graceElapsed(away);
  assertEquals(offline, { kind: "unreachable", since: 10 });
  assertStrictEquals(lost(offline, 100), offline);
  assertStrictEquals(graceElapsed(offline), offline);
  assertEquals(reached(offline), { kind: "live" });
  assertEquals(reached(away), { kind: "live" });
  assertEquals(refused(offline, "probe failed"), {
    kind: "unreachable",
    since: 10,
    refused: "probe failed",
  });
  assertEquals(refused(refused(offline, "probe failed")), {
    kind: "unreachable",
    since: 10,
    refused: undefined,
  });
});

Deno.test("only the serving build offers reload; a refusal supersedes an advisory", () => {
  const a = { build: "a", instance: "one" };
  const restarted = { build: "a", instance: "two" };
  const upgraded = { build: "b", instance: "three" };
  const offline: ServerContinuity = { kind: "unreachable", since: 1 };
  const first = welcomed(offline, {}, a);
  assertEquals(first, {
    state: { kind: "live" },
    memory: { baseline: a, current: a },
  });
  assertEquals(welcomed(offline, first.memory, a), first);
  assertEquals(welcomed(offline, first.memory, restarted), {
    state: { kind: "live", restarted: { instance: "two", updated: false } },
    memory: { baseline: a, current: restarted },
  });
  assertEquals(welcomed(offline, first.memory, upgraded), {
    state: { kind: "live", restarted: { instance: "three", updated: true } },
    memory: { baseline: upgraded, current: upgraded },
  });
  for (const page of [{ build: "a" }, {}]) {
    const memory = { ...first.memory, page };
    const change = welcomed(offline, memory, upgraded);
    assertEquals(change, {
      state: { kind: "updated", reason: "assets", build: "b" },
      memory: { page, baseline: a, current: upgraded },
    });
    assertEquals(lost(change.state, 20), { kind: "away", since: 20 });
    const rejected = outdated(change.state, "protocol", { protocol: 999 });
    assertEquals(rejected, {
      kind: "updated",
      reason: "protocol",
      protocol: 999,
    });
    assertStrictEquals(lost(rejected, 20), rejected);
    assertEquals(welcomed(change.state, change.memory, a), {
      state: { kind: "live", restarted: { instance: "one", updated: false } },
      memory,
    });
  }
  assertEquals(welcomed(offline, { page: { build: "a" } }, upgraded).state, {
    kind: "updated",
    reason: "assets",
    build: "b",
  });
});

Deno.test("only the page's own server upgrades in place, once per target", () => {
  const assets: ServerContinuity = {
    kind: "updated",
    reason: "assets",
    build: "b2",
  };
  const page = { page: { build: "b1" } };
  assertEquals(autoUpgradeKey(assets, page), "assets:b2");
  assertEquals(
    autoUpgradeKey({ kind: "updated", reason: "protocol", protocol: 9 }, page),
    "protocol:protocol-9",
  );
  // A remote server's build never reloads this page's assets.
  assertEquals(autoUpgradeKey(assets, {}), undefined);
  assertEquals(autoUpgradeKey({ kind: "live" }, page), undefined);
  // Not while the server is still being checked; once it is back.
  const checking = { since: 1, check: { kind: "checking", attempts: 1 } };
  assertEquals(
    autoUpgradeKey(
      { ...assets, outage: checking } as ServerContinuity,
      page,
    ),
    undefined,
  );
  assertEquals(
    autoUpgradeKey(
      {
        ...assets,
        outage: { since: 1, check: { kind: "back", attempts: 2 } },
      } as ServerContinuity,
      page,
    ),
    "assets:b2",
  );

  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
  assertEquals(claimUpgrade(storage, "n", "assets:b2"), true);
  // Back on the old build after reloading: the notice offers Reload instead.
  assertEquals(claimUpgrade(storage, "n", "assets:b2"), false);
  assertEquals(claimUpgrade(storage, "n", "assets:b3"), true);
  // Without storage, one attempt per page.
  const claims = new Set<string>();
  assertEquals(claimUpgrade(null, "n", "k", claims), true);
  assertEquals(claimUpgrade(null, "n", "k", claims), false);
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem() {},
  };
  assertEquals(claimUpgrade(broken, "n", "j", claims), true);
  assertEquals(claimUpgrade(broken, "n", "j", claims), false);
});

Deno.test("reading whether an upgrade was spent never spends it", () => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
  const claims = new Set<string>();
  assertEquals(upgradeSpent(storage, "n", "assets:b2", claims), false);
  assertEquals(upgradeSpent(storage, "n", "assets:b2", claims), false);
  assertEquals(claimUpgrade(storage, "n", "assets:b2", claims), true);
  assertEquals(upgradeSpent(storage, "n", "assets:b2", claims), true);
  assertEquals(upgradeSpent(storage, "n", "assets:b3", claims), false);
  // Storage that refuses writes keeps the claim for this page.
  const readOnly = {
    getItem: () => null,
    setItem() {
      throw new Error("denied");
    },
  };
  assertEquals(claimUpgrade(readOnly, "m", "k", claims), true);
  assertEquals(upgradeSpent(readOnly, "m", "k", claims), true);
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
  };
  assertEquals(upgradeSpent(broken, "o", "j", claims), false);
  assertEquals(
    claimUpgrade({ ...broken, setItem() {} }, "o", "j", claims),
    true,
  );
  assertEquals(upgradeSpent(broken, "o", "j", claims), true);
});
