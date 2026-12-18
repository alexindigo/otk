// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { SessionDemand } from "../../../../core/reports/legacy-binding.ts";

function recorder() {
  const demand = new SessionDemand(), changes: [string, number][] = [];
  demand.bind((id, count) => changes.push([id, count]));
  return { demand, changes };
}

Deno.test("a helper hold subscribes a child nobody views and releases it", () => {
  const { demand, changes } = recorder();
  demand.hold("child", true);
  demand.hold("child", true);
  demand.hold("child", false);
  assertEquals(changes, [["child", 1], ["child", 0]]);
});

Deno.test("a viewer leaving a held child keeps the subscription", () => {
  const { demand, changes } = recorder();
  demand.view("child", 1);
  demand.hold("child", true);
  demand.view("child", 0);
  assertEquals(demand.count("child"), 1);
  demand.hold("child", false);
  assertEquals(changes, [
    ["child", 1],
    ["child", 2],
    ["child", 1],
    ["child", 0],
  ]);
});

Deno.test("cleared demand forgets viewers and holds", () => {
  const { demand } = recorder();
  demand.view("a", 2);
  demand.hold("b", true);
  demand.clear();
  assertEquals([demand.count("a"), demand.count("b")], [0, 0]);
});
