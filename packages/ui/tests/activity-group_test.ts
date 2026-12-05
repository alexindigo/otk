// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { activityGroupRenderable } from "../components/activity-group.ts";

Deno.test("D113: a projected activity frame does not wait for its disclosure body", () => {
  const empty = {
    key: "activity",
    title: "Activity",
    members: [],
    revision: 0,
  };
  const closed = () => ({ open: () => false, chosen: () => false });
  assertEquals(activityGroupRenderable(empty, closed), false);
  assertEquals(
    activityGroupRenderable(empty, closed, { admitted: true }),
    true,
  );
  assertEquals(
    activityGroupRenderable(empty, closed, { hasContent: () => false }),
    false,
  );
  assertEquals(
    activityGroupRenderable(empty, closed, { collapsible: false }),
    true,
  );
});
