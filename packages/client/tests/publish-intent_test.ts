// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  advanceIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "../publish-intent.ts";
import { RequestTracker } from "../requests.ts";

Deno.test("publishIntent remembers before publishing, then runs the effects", () => {
  const pending = new Map<string, IntentFlight<number>>();
  const events: (string | number | undefined)[] = [];
  const hooks = {
    admit: (_key: string, choice: number) => choice,
    supersede: (choice: number) => events.push(choice),
    remember: () => events.push("remember", pending.get("setting")?.flight),
    publish: () => events.push("publish", pending.get("setting")?.queued),
    published: () => events.push("published"),
    pump: () => events.push("pump"),
  };
  publishIntent(pending, [["setting", 1]], hooks);
  publishIntent(pending, [["setting", 2]], hooks);
  publishIntent(pending, [["setting", 3]], hooks);
  assertEquals(events, [
    "remember",
    1,
    "publish",
    undefined,
    "published",
    "pump",
    "remember",
    1,
    "publish",
    2,
    "published",
    "pump",
    2,
    "remember",
    1,
    "publish",
    3,
    "published",
    "pump",
  ]);
});

Deno.test("advanceIntent retains only the latest successor and fences stale settlement", () => {
  const prior = { flight: 1, queued: 3 };
  const pending = new Map([["setting", prior]]) as Map<
    string,
    IntentFlight<number>
  >;
  const admit = (_key: string, choice: number) => choice;
  assertEquals(advanceIntent(pending, "setting", prior, admit), true);
  assertEquals(pending.get("setting"), { flight: 3 });
  assertEquals(advanceIntent(pending, "setting", prior, admit), false);
  assertEquals(
    advanceIntent(pending, "setting", pending.get("setting")!, admit),
    true,
  );
  assertEquals(pending.size, 0);
});

Deno.test("blocked collection custody does not prevent restoring or publishing an intent", () => {
  const blocked = () => {
    throw new DOMException("Blocked", "SecurityError");
  };
  const where = {
    scope: ["server", "test"],
    clientID: "client",
    principal: "principal",
    decode: String,
  };
  const custody = intentWriteThrough({
    ...where,
    storage: { getItem: blocked, setItem: blocked, removeItem: blocked },
  });
  const pending = custody.load();
  const flight = { value: "new", intent: { clientID: "client", key: "id" } };
  const effects: string[] = [];
  publishIntent(pending, [["item", flight]], {
    admit: (_key, choice) => choice,
    remember: () => custody.save(pending),
    publish: () => effects.push("publish"),
    pump: () => effects.push("pump"),
  });
  assertEquals(pending.get("item")?.flight, flight);
  assertEquals(effects, ["publish", "pump"]);
  custody.save([]);
  const corrupt = intentWriteThrough({
    ...where,
    storage: { getItem: () => "{", setItem() {}, removeItem() {} },
  });
  assertThrows(() => corrupt.load(), SyntaxError);
});

Deno.test("restored journals keep unknown admitted input out of controls and advance a settled flight", () => {
  const tracker = new RequestTracker({ reconcileStorage: true, send() {} });
  const window = { id: crypto.randomUUID(), expiresAt: Date.now() + 10_000 };
  tracker.connect(window, 10, "principal");
  const map = new Map<string, string>();
  const options = {
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    },
    scope: ["test", "project-names"],
    clientID: tracker.clientID,
    principal: "principal",
    decode: (value: unknown) => String(value),
    identify: () => ({ method: "project.update" }),
    check: tracker,
  };
  const choice = (value: string, admitted = false): HeldIntent<string> => ({
    value,
    intent: tracker.intent(),
    ...(admitted
      ? { admission: { window: window.id, principal: "principal" } }
      : {}),
  });
  const unknown = choice("Retain without resending", true);
  const missing = choice("Retry with its original authority", true);
  const settled = choice("Already written", true);
  const queued = choice("Next edit");
  const unsent = choice("Never submitted");
  const journal = intentWriteThrough(options);
  journal.save([
    ["unknown", { flight: unknown }],
    ["missing", { flight: missing }],
    ["settled", { flight: settled, queued }],
    ["unsent", { flight: unsent }],
  ]);
  const active = new Map<string, IntentFlight<HeldIntent<string>>>();
  const restored = intentWriteThrough(options);
  restored.restore((slot, pair) => {
    active.set(slot, pair);
    return true;
  }, () => restored.save(active));
  const owner = tracker.storageOwner("local");
  owner.reconcile(() => ({ state: "unavailable" }), "local");
  assertEquals(active.size, 0);
  assertEquals([...owner.records()].length, 4);
  const missingInput = { state: "absent", inputRequired: true } as const;
  owner.reconcile((probe) => {
    const key = probe.kind === "intent" && probe.intent.key;
    if (key === missing.intent.key) return missingInput;
    return { state: key === settled.intent.key ? "settled" : "absent" };
  }, "local");
  assertEquals([...active].map(([slot, { flight }]) => [slot, flight.value]), [
    ["missing", missing.value],
    ["settled", "Next edit"],
    ["unsent", "Never submitted"],
  ]);
  assertEquals(active.get("missing")?.flight, missing);
  assertEquals([...owner.records()], []);
  const [saved] = map.values();
  assertEquals(saved.includes(unknown.value), true);
  assertEquals(saved.includes(settled.value), false);
  const reopened = intentWriteThrough(options);
  assertEquals([...reopened.load().keys()], ["missing", "settled", "unsent"]);
  tracker.stop();
});
