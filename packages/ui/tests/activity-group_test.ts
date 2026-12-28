// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  activityGroupDirectOutgoing,
  activityGroupRenderable,
  activityGroupUsesSpine,
} from "../components/activity-group.ts";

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

Deno.test("outgoing intervals render directly on the right and never activate the left assistant spine", () => {
  assertEquals(
    activityGroupDirectOutgoing({ interval: true, direction: "outgoing" }),
    true,
  );
  assertEquals(
    activityGroupDirectOutgoing({ interval: false, direction: "outgoing" }),
    false,
  );
  assertEquals(
    activityGroupDirectOutgoing({ interval: true, direction: undefined }),
    false,
  );
  assertEquals(activityGroupUsesSpine({ direction: "outgoing" }, 2), false);
  assertEquals(activityGroupUsesSpine({ direction: undefined }, 2), true);
  assertEquals(activityGroupUsesSpine({ direction: undefined }, 0), false);
});
