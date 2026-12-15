// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { V2SessionCache } from "../session-cache.ts";
import { type metadata, reportedSession } from "../metadata.ts";

Deno.test("V2 remembers its own report and evidence, not admitted index projections", function testSessionCache() {
  const activity = {
    terminal: 2,
    runID: "run",
    work: { keys: ["shell"], fresh: true },
    permissions: { keys: ["approval"], fresh: true },
  };
  const retry = { attempt: 2, message: "Retrying", next: 4 };
  const row = {
    id: "opcv2-child",
    parentID: "opcv2-parent",
    title: "Native title",
    directory: "/work",
    projectID: "project",
    status: "retry",
    retry,
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    activity,
    activityAuthority: "current",
    owner: "OTK",
    hierarchyRevision: 27,
    attention: {
      permissions: 8,
      childPermissions: 4,
      questions: 1,
      childQuestions: 2,
      error: "Failed",
      errorState: { revision: 7, observations: [] },
    },
  } satisfies ReturnType<typeof metadata> & {
    owner: string;
    hierarchyRevision: number;
    activity: { permissions: typeof activity.permissions };
  };
  const native = new V2SessionCache();
  const fact = reportedSession(row);
  native.remember(fact, row);
  assertEquals(native.fact(row.id), fact);
  assertEquals(native.directory(row.id), "/work");
  assertEquals(native.label(row.id), "Native title");
  assertEquals(native.retry(row.id), retry);
  assertEquals({
    parentID: native.fact(row.id)?.parentID,
    runID: native.fact(row.id)?.activity?.terminal?.runID,
  }, {
    parentID: row.parentID!,
    runID: "run",
  });
  assertEquals(
    [...native.entries()].filter((entry) => entry.parentID === row.parentID)
      .map(({ id }) => id),
    [row.id],
  );
  const own = native.row(row.id)!;
  assertEquals([
    Reflect.get(own, "owner"),
    Reflect.get(own, "hierarchyRevision"),
    own.activity && Reflect.get(own.activity, "permissions"),
  ], [
    undefined,
    undefined,
    undefined,
  ]);
  assertEquals(own.attention, {
    permissions: 0,
    childPermissions: 0,
    questions: 0,
    childQuestions: 0,
    error: row.attention.error,
    errorState: row.attention.errorState,
  });
  assertEquals(own.activity?.work, activity.work);
  assertEquals(own.activity?.delivered, undefined);
  assertEquals(
    [...native.entries()].map(function id(entry) {
      return entry.id;
    }),
    [row.id],
  );
  native.remove(row.id);
  assertEquals(native.row(row.id), undefined);
  assertEquals(native.fact(row.id), undefined);
  assertEquals(native.directory(row.id), undefined);
  native.observeDirectory(row.id, "/observed");
  assertEquals(native.fact(row.id), undefined);
  assertEquals(native.directory(row.id), "/observed");
  native.remember(fact, row);
  native.clear();
  assertEquals([...native.entries()], []);
  assertEquals(native.directory(row.id), undefined);
});
