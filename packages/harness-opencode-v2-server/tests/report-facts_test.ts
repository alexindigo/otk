// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertObjectMatch } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { activityBodySource } from "../classify.ts";
import { reportedSession, reportedSessionRead } from "../metadata.ts";
import { reportedProject, reportedProjects } from "../project-presentation.ts";
import { nativePartFact } from "../transcript-reports.ts";

Deno.test("V2 reports native session fields and supervision evidence without OTK owners or counts", function testSessionReport() {
  const pending = { pending: ["queued"], continuation: ["work"] };
  const retry = { attempt: 2, message: "Retrying", next: 50 };
  const fact = reportedSession({
    id: "opcv2-child",
    parentID: "opcv2-root",
    title: "Session",
    directory: "/work",
    projectID: "project",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    agent: "helper",
    checkoutRoot: "/work",
    activityAuthority: "current",
    status: "retry",
    retry,
    owner: "sidecar",
    activity: {
      completion: pending,
      delivered: undefined,
      terminalOrigin: "historical",
      terminal: 10,
      legacyAcknowledgement: null,
      work: { keys: ["work"], fresh: true },
      permissions: { keys: ["permission"], fresh: true },
      inputs: { keys: ["form"], fresh: true },
    },
    attention: {
      permissions: 1,
      questions: 1,
      childPermissions: 2,
      childQuestions: 2,
      error: "Failed",
    },
  });
  assertObjectMatch(fact, {
    id: "opcv2-child",
    parentID: "opcv2-root",
    workspace: { kind: "directory", path: "/work" },
    nativeProject: "project",
    title: "Session",
    created: 1,
    updated: 2,
    archived: false,
    checkoutRoot: "/work",
    agent: "helper",
    retry,
    error: "Failed",
    activity: {
      session: "opcv2-child",
      state: "retrying",
      completion: pending,
      withdrawn: ["delivered"],
      terminal: { terminal: 10, origin: "historical", acknowledgement: null },
      work: { keys: ["work"], fresh: true },
    },
  });
  assertEquals([
    "owner" in fact,
    "attention" in fact,
    "permissions" in fact.activity!,
    "inputs" in fact.activity!,
  ], [false, false, false, false]);
});

Deno.test("V2 reports structured session errors and explicitly clears a recovered failure", function testSessionFailureReport() {
  const row: Parameters<typeof reportedSession>[0] = {
    id: "opcv2-child",
    title: "Owner",
    directory: "/work",
    projectID: "repo",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  assertEquals(reportedSession(row).cleared, undefined);
  const failure = {
    revision: 7,
    observations: [{
      id: "disk",
      source: "http" as const,
      message: "Disk full",
    }],
  };
  row.attention.errorState = failure;
  assertEquals(reportedSession(row).failure, failure);
  assertEquals(reportedSession(row).cleared, undefined);
  row.attention.errorState = { revision: 8, observations: [] };
  const recovered = reportedSession(row);
  assertEquals(recovered.cleared, ["failure"]);
  assertEquals(recovered.failure, { revision: 8, observations: [] });
});

Deno.test("V2 maps the legacy keyed read without inventing live activity", function testKeyedSessionReport() {
  assertEquals(
    reportedSessionRead({
      id: "opcv2-child",
      parentID: "opcv2-root",
      directory: "/work",
      projectID: "repo",
      title: "Owner",
      time: { created: 1, updated: 2 },
      archived: true,
      error: "Failed",
    }),
    {
      id: "opcv2-child" as SessionID,
      parentID: "opcv2-root" as SessionID,
      workspace: { kind: "directory", path: "/work" },
      nativeProject: "repo",
      title: "Owner",
      created: 1,
      updated: 2,
      archived: true,
      error: "Failed",
    },
  );
});

Deno.test("V2 reports exact directory counts, multiple native owners and unknown population", function testProjectReports() {
  const presentation = { id: "repo", name: "Project", color: "#d03333" };
  const nativeProject = { updated: 15, topology: "inventory" };
  assertEquals(reportedProject({ presentation, ...nativeProject }), {
    ...presentation,
    ...nativeProject,
  });
  const result = reportedProjects([
    {
      directory: "/work",
      presentation,
      nativeProject,
      sessionCount: 0,
      lastActivity: null,
      authority: "current",
    },
    {
      directory: "/work/shared",
      sessionCount: 3,
      lastActivity: 10,
      authority: "current",
      identities: [{ repoID: "repo", source: "native" }, {
        repoID: "other",
        source: "native",
      }],
    },
    {
      directory: "/work/unknown",
      presentation,
      nativeProject,
      sessionCount: null,
      lastActivity: null,
      authority: "unknown",
    },
  ]);
  assertEquals(result.projects, [{
    ...presentation,
    ...nativeProject,
    directories: ["/work", "/work/unknown"],
  }]);
  assertEquals(
    result.directories.map(function coverage(row) {
      return [row.directory, row.sessions, row.updated, row.owners];
    }),
    [
      ["/work", 0, undefined, ["repo"]],
      ["/work/shared", 3, 10, ["repo", "other"]],
      ["/work/unknown", 0, undefined, ["repo"]],
    ],
  );
  assertEquals(result.directories[2].populationUnknown, true);
  assertEquals(
    result.directories[1].identity?.map(function repoID(row) {
      return row.repoID;
    }),
    ["repo", "other"],
  );
});

Deno.test("activityBodySource and nativePartFact preserve text on JSON-restored retained activity bodies", function testRestoredActivityBody() {
  const restoredBlocks = JSON.parse(JSON.stringify([
    {
      b: "paragraph",
      inline: [
        { i: "text", text: "Retrying after " },
        { i: "strong", inline: [{ i: "text", text: "rate limit" }] },
        { i: "text", text: ": " },
        { i: "code", text: "429" },
      ],
    },
    {
      b: "list",
      ordered: false,
      items: [
        {
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: "step one" }],
          }],
        },
        {
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: "step two" }],
          }],
        },
      ],
    },
  ]));
  const restoredText = activityBodySource(restoredBlocks);
  assertEquals(
    restoredText,
    "Retrying after **rate limit**: `429`\n\n- step one\n- step two",
  );
  const restoredPart = {
    kind: "external" as const,
    id: "ext-retry",
    name: "retry",
    activity: {
      kindLabel: "Retry",
      layout: "row" as const,
      category: "record" as const,
      tone: "error" as const,
      title: "Retrying",
      state: {
        key: "retrying",
        label: "Retrying",
        facts: { active: true, terminal: false },
      },
      body: restoredBlocks,
    },
  };
  const fact = nativePartFact(restoredPart, "m1");
  assertEquals(
    fact.activity?.body,
    "Retrying after **rate limit**: `429`\n\n- step one\n- step two",
  );
  // Single code block continues returning raw code text directly.
  assertEquals(
    activityBodySource(
      JSON.parse(JSON.stringify([{ b: "code", text: "ls -la" }])),
    ),
    "ls -la",
  );
});
