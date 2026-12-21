// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  ProjectsNativeCapability,
  ProjectsReport,
  RequestsReport,
  SessionID,
  SessionsReport,
} from "../mod.ts";

Deno.test("session reports support optional native supervision evidence", function testActivityFacts() {
  const session = "tstv1-child" as SessionID;
  const parentID = "tstv1-parent" as SessionID;
  const report: SessionsReport = {
    stream: "live",
    activity: [{ session, state: "busy" }, {
      session,
      state: "ended",
      outcome: "idle",
      work: {
        keys: ["work"],
        fresh: true,
        shellsComplete: true,
        terminalShells: ["shell"],
        items: [{
          id: "work",
          kind: "example.work",
          label: "Work",
          title: "Run",
          startedAt: 1,
        }],
      },
      inputs: { keys: ["request"], fresh: false },
      permissions: { keys: ["permission"], fresh: true },
      completion: { pending: ["queued"], continuation: ["next"], confirmed: 2 },
      terminal: {
        terminal: 2,
        runID: "run",
        outcome: "succeeded",
        origin: "live",
        observedLive: true,
        acknowledgement: null,
        failure: {
          code: "native.failed",
          retry: "none",
          diagnosticID: "failure",
          facts: { reason: "Run failed" },
        },
      },
      delivered: { parentID, receipt: "receipt", terminal: 2, runID: "run" },
    }],
  };
  const [minimal, observed] = report.activity!;
  assertEquals(minimal.work, undefined);
  assertEquals(observed.work?.items?.[0]?.kind, "example.work");
  assertEquals(observed.inputs?.fresh, false);
  assertEquals(observed.terminal?.terminal, observed.delivered?.terminal);
  assertEquals(observed.delivered?.parentID, parentID);
  assertEquals(observed.permissions?.keys, ["permission"]);
  assertEquals(observed.completion?.continuation, ["next"]);
  assertEquals(observed.terminal?.observedLive, true);
  assertEquals(observed.terminal?.acknowledgement, null);
  assertEquals(observed.terminal?.failure?.facts?.reason, "Run failed");
});

Deno.test("project reports distinguish unknown population from a known empty scope", function testProjectPopulation() {
  const report: ProjectsReport = {
    stream: "live",
    origin: "edit",
    upsert: [{ id: "first" }, { id: "second" }],
    directories: {
      items: [{ directory: "/empty", sessions: 0, owners: [] }, {
        directory: "/active",
        sessions: 2,
        updated: 42,
        owners: ["first", "second"],
        identity: [{
          source: "native",
          repoID: "first",
          canonicalRoot: "/root",
        }],
      }],
      complete: { authority: "current" },
    },
  };
  assertEquals(report.origin, "edit");
  assertEquals(report.directories?.items[0]?.sessions, 0);
  assertEquals(report.directories?.items[0]?.owners, []);
  assertEquals(report.directories?.items[1]?.owners, ["first", "second"]);
  assertEquals(report.directories?.items[1]?.updated, 42);
  assertEquals(
    report.directories?.items[1]?.identity?.[0]?.canonicalRoot,
    "/root",
  );
});

Deno.test("native inventory reads return project and directory facts separately", async function testNativeInventory() {
  const capability: ProjectsNativeCapability = {
    list() {
      return Promise.resolve({
        projects: [{ id: "native" }],
        directories: [{ directory: "/empty", sessions: 0, owners: [] }],
      });
    },
  };
  const result = await capability.list!({}, {
    signal: new AbortController().signal,
  });
  assertEquals(result.projects.map(({ id }) => id), ["native"]);
  assertEquals(result.directories.map(({ directory }) => directory), [
    "/empty",
  ]);
});

Deno.test("request completeness can target a single view kind", function testRequestCompleteness() {
  const report: RequestsReport = {
    stream: "live",
    session: "tstv1-session" as SessionID,
    complete: { kind: "permission", ids: [], authority: "current" },
  };
  assertEquals(report.complete?.kind, "permission");
});
