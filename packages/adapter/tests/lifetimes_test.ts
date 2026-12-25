// SPDX-License-Identifier: LGPL-3.0-only
import type { TurnID } from "../mod.ts";
import {
  endedByRestart,
  expiresOnRestart,
  isHistoryRewrite,
  isOwnedByTurn,
  isRuntimeOwned,
} from "../lifetimes.ts";

function assertEquals(actual: unknown, expected: unknown, label = "") {
  if (actual !== expected) {
    throw new Error(`${label} expected ${expected}, got ${actual}`);
  }
}

Deno.test("a restart ends the runtime it names, or every other one when it names none", () => {
  const named = { previousRuntimeID: "old", runtimeID: "new" };
  const unnamed = { runtimeID: "new" };
  for (
    const [runtimeID, whenNamed, whenUnnamed] of [
      ["old", true, true],
      ["sibling", false, true],
      ["new", false, false],
      [undefined, false, true],
    ] as const
  ) {
    assertEquals(endedByRestart(runtimeID, named), whenNamed, `${runtimeID}`);
    assertEquals(
      endedByRestart(runtimeID, unnamed),
      whenUnnamed,
      `${runtimeID}`,
    );
  }
});

Deno.test("only callback requests and runtime tasks expire with their runtime", () => {
  const event = { previousRuntimeID: "old", runtimeID: "new" };
  for (
    const [lifetime, owned] of [
      ["callback", true],
      ["runtime", true],
      ["message", false],
      ["durable", false],
      ["turn", false],
    ] as const
  ) {
    assertEquals(isRuntimeOwned({ lifetime }), owned, lifetime);
    assertEquals(
      expiresOnRestart({ lifetime, runtimeID: "old" }, event),
      owned,
      lifetime,
    );
    assertEquals(
      expiresOnRestart({ lifetime, runtimeID: "new" }, event),
      false,
      lifetime,
    );
  }
});

Deno.test("history rewrites are told apart from lost stream positions", () => {
  for (const reason of ["compaction", "revert", "branch"]) {
    const event = { reason, historyRevision: "same" };
    assertEquals(isHistoryRewrite(event, "same"), true, reason);
    assertEquals(isHistoryRewrite(event, undefined), true, reason);
  }
  for (const reason of ["gap", "invalid-native-event"]) {
    const event = { reason, historyRevision: "same" };
    assertEquals(isHistoryRewrite(event, "same"), false, reason);
    assertEquals(isHistoryRewrite(event, undefined), false, reason);
    assertEquals(isHistoryRewrite(event, "earlier"), true, reason);
  }
});

Deno.test("a turn owns only the turn tasks that name it", () => {
  const turnID = "turn" as TurnID;
  assertEquals(isOwnedByTurn({ lifetime: "turn", turnID }, turnID), true);
  assertEquals(
    isOwnedByTurn({ lifetime: "turn", turnID: "other" as TurnID }, turnID),
    false,
  );
  assertEquals(isOwnedByTurn({ lifetime: "turn" }, turnID), false);
  assertEquals(isOwnedByTurn({ lifetime: "runtime", turnID }, turnID), false);
  assertEquals(isOwnedByTurn({ lifetime: "durable", turnID }, turnID), false);
});
