// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { entityKey, type IndexMetadata } from "@otk/protocol";
import {
  EntityStates,
  PERMISSION_GRACE_MS,
  permissionSlot,
} from "../../../core/index/entity-states.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { ManualClock } from "../../support/manual-clock.ts";

Deno.test("server permission deadlines publish one verdict to the session, task and project", () => {
  const clock = new ManualClock();
  const root: IndexMetadata = {
    id: "root",
    directory: "/p",
    projectID: "p",
    title: "Root",
    archived: false,
    status: "idle",
    timeCreated: 0,
    timeUpdated: 0,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const supervision = new SessionSupervision();
  const states = new EntityStates(
    supervision,
    {
      getMetadata: (id) => id === root.id ? root : undefined,
      ancestors: (id) => id === "helper" ? [root.id] : [],
      descendants: (id) => new Set(id === root.id ? [id, "helper"] : [id]),
    },
    () => {},
    clock,
    undefined,
    undefined,
    () => ({ kind: "unassigned", rootID: root.id, visibility: "legacy" }),
  );
  const put = (...keys: string[]) =>
    states.session({
      ...root,
      id: "helper",
      parentID: root.id,
      activity: {
        work: { keys: ["run"], fresh: true },
        permissions: { keys, fresh: true },
      },
    }, 0);
  const session = () => states.get(entityKey("session", "helper"));
  const task = () => states.get(entityKey("task", "session/root"));
  const project = () => states.get(entityKey("project", "/p"));
  states.project("/p", ["/p"]);
  states.session(root, 0);
  states.member("helper", "/p");
  put("old");
  assertEquals(session()?.state, "working");
  assertEquals(task()?.helpers?.counts, {
    running: 1,
    needsYou: 0,
    finished: 0,
  });
  clock.advanceTo(400);
  put("new");
  clock.advanceTo(PERMISSION_GRACE_MS);
  assertEquals(session()?.state, "working");
  clock.advanceTo(400 + PERMISSION_GRACE_MS - 1);
  assertEquals(project()?.state, "working");
  clock.advanceTo(400 + PERMISSION_GRACE_MS);
  assertEquals(session()?.state, "blocked");
  assertEquals(task()?.state, "blocked");
  assertEquals(task()?.helpers?.counts, {
    running: 0,
    needsYou: 1,
    finished: 0,
  });
  assertEquals(project()?.state, "blocked");
  put();
  assertEquals(project()?.state, "working");
  assertEquals(session()?.evidence?.requests?.permissions, []);
  assertEquals(session()?.evidence?.permissionSlotHeld, true);
  assertEquals(clock.pending, 1);

  // The native inventory lists the automatic request first. Policy selects
  // the second identity; neither the lamp nor its evidence may borrow the first.
  supervision.permissions(() => ["manual"]);
  put("automatic", "manual");
  assertEquals(session()?.state, "working");
  clock.advanceTo(400 + 2 * PERMISSION_GRACE_MS);
  assertEquals(session()?.evidence?.requests?.permissions, [{ id: "manual" }]);
  assertEquals(project()?.state, "blocked");
  assertEquals(session()?.evidence?.permissionSlotHeld, undefined);
  put();
  clock.advanceTo(400 + 3 * PERMISSION_GRACE_MS);
  assertEquals(session()?.evidence?.permissionSlotHeld, undefined);
  assertEquals(clock.pending, 0);
});

Deno.test("permission slot is held only after an eligible permission and through an in-time successor", () => {
  const deadline = PERMISSION_GRACE_MS;
  assertEquals(permissionSlot(undefined, false, 0, -Infinity, Infinity), {
    wake: Infinity,
  });
  const { slot, wake } = permissionSlot(
    { kind: "active" },
    false,
    0,
    -Infinity,
    Infinity,
  );
  assertEquals(slot, { kind: "holding", until: deadline });
  assertEquals(wake, deadline);
  assertEquals(permissionSlot(slot, false, deadline, deadline, Infinity), {
    wake: Infinity,
  });
  assertEquals(
    permissionSlot(slot, false, deadline - 1, -Infinity, 2 * deadline - 1),
    {
      slot,
      wake: 2 * deadline - 1,
    },
  );
});

Deno.test("a fresh but ineligible permission does not age into its grace", () => {
  const clock = new ManualClock();
  const supervision = new SessionSupervision();
  const entry: IndexMetadata = {
    id: "helper",
    directory: "/p",
    projectID: "p",
    title: "Helper",
    archived: false,
    status: "busy",
    timeCreated: 0,
    timeUpdated: 0,
    attention: {
      permissions: 1,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    activity: { permissions: { keys: ["pending"], fresh: true } },
  };
  const states = new EntityStates(
    supervision,
    {
      requestID: (_session, _kind, id) => `public-${id}`,
      getMetadata: () => entry,
      descendants: () => new Set([entry.id]),
      ancestors: () => [],
    },
    () => {},
    clock,
  );
  try {
    supervision.permissions(() => []);
    states.session(entry, 0);
    assertEquals(clock.pending, 0);
    clock.advanceTo(2 * PERMISSION_GRACE_MS);
    supervision.permissions((_id, keys) => keys);
    states.session(entry, 0);
    assertEquals(clock.pending, 1);
    clock.advanceTo(3 * PERMISSION_GRACE_MS - 1);
    assertEquals(states.releasedPermissions(entry.id), []);
    clock.advanceTo(3 * PERMISSION_GRACE_MS);
    assertEquals(states.releasedPermissions(entry.id), [{
      id: "public-pending",
    }]);
  } finally {
    states.close();
  }
});
