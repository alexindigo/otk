// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { V1SessionCache } from "../session-cache.ts";
import {
  permissionFact,
  projectFacts,
  questionFact,
  sessionFact,
  sessionReadFact,
  terminalFact,
} from "../report-facts.ts";
import { mapIndex, mapSession } from "../map.ts";

function nativeRow(id: string, parentID?: string) {
  return {
    id,
    parentID,
    projectID: "project",
    directory: "/p",
    title: id,
    time: { created: 1, updated: 2 },
  };
}

Deno.test("V1 report cache keeps detached facts and native routing", function testSessionCache() {
  const parent = mapIndex(nativeRow("parent"));
  const child = mapIndex(nativeRow("child", "parent"));
  const cache = new V1SessionCache();
  cache.remember(child, sessionFact(child));
  cache.remember(parent, sessionFact(parent));
  child.title = "mutated";
  assertEquals(cache.row(child.id)?.title, "child");
  assertEquals(cache.fact(child.id)?.parentID, parent.id);
  assertEquals([...cache.ancestors(child.id)], [parent.id]);
  assertEquals([...cache.entries()].map((row) => row.id), [
    child.id,
    parent.id,
  ]);
  cache.remove(child.id);
  assertEquals(cache.fact(child.id), undefined);
  cache.clear();
  assertEquals([...cache.entries()], []);
});

Deno.test("V1 reports native activity, explicit withdrawal and no projected counts", function testActivityFact() {
  const entry = mapIndex(nativeRow("child", "parent"));
  entry.status = "retry";
  entry.activityAuthority = "current";
  entry.attention.childPermissions = 4;
  entry.activity = {
    terminal: 42,
    runID: "run",
    outcome: "failed",
    terminalOrigin: "live",
    delivered: undefined,
    completion: undefined,
  };
  const fact = sessionFact(entry);
  assertEquals("attention" in fact, false);
  assertEquals(fact.workspace, { kind: "directory", path: "/p" });
  assertEquals(fact.activity?.state, "retrying");
  assertEquals(fact.activity?.withdrawn, ["completion", "delivered"]);
  assertEquals(fact.activity?.terminal, terminalFact(entry.activity));
  assertEquals(fact.activity?.terminal?.outcome, "failed");
  assertEquals(
    sessionReadFact(mapSession(nativeRow("child", "parent"))).activity,
    undefined,
  );
});

Deno.test("V1 reports request facts without index recipient routes", function testRequestFacts() {
  const permission = permissionFact({
    id: "p",
    sessionID: "session",
    kind: "shell",
    title: "command",
    time: 42,
    options: [],
    alwaysPatterns: [],
    patterns: [],
    detail: { kind: "generic", summary: "command" },
  }, false);
  const question = questionFact({
    id: "q",
    sessionID: "session",
    questions: [],
  }, true);
  assertEquals([
    permission.kind,
    permission.permissionKind,
    permission.fresh,
    permission.time,
  ], ["permission", "shell", false, 42]);
  assertEquals(question, {
    id: "q",
    questions: [],
    kind: "question",
    fresh: true,
  });
  assertEquals("sessionID" in permission, false);
});

Deno.test("V1 reports directory population independently from project presentation", function testProjectFacts() {
  const { projects, directories } = projectFacts([
    {
      directory: "/known",
      sessionCount: 0,
      lastActivity: null,
      authority: "current",
      presentation: { id: "a", name: "Project" },
    },
    {
      directory: "/unknown",
      sessionCount: null,
      lastActivity: null,
      authority: "unknown",
      identities: [{ repoID: "a", source: "native" }, {
        repoID: "b",
        source: "native",
      }],
    },
  ]);
  assertEquals(projects, [{
    id: "a",
    name: "Project",
    directories: ["/known"],
  }]);
  assertEquals(
    directories.map((
      item,
    ) => [item.directory, item.sessions, item.populationUnknown, item.owners]),
    [
      ["/known", 0, undefined, ["a"]],
      ["/unknown", 0, true, ["a", "b"]],
    ],
  );
});
