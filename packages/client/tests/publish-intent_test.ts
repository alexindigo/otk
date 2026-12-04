// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  advanceIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "../publish-intent.ts";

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
