// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { pendingReport, V2Pending } from "../pending.ts";

Deno.test("pending reports carry permission details and form views without recipient routes", function testPendingReport() {
  const session = "opcv2-owner" as SessionID;
  const permission = {
    id: "approval",
    kind: "bash",
    title: "Shell",
    patterns: ["pwd"],
    alwaysPatterns: [],
    options: [],
    time: 2,
    detail: { kind: "bash" as const, command: "pwd", cwd: "/work" },
  };
  const { kind, ...expected } = permission;
  assertEquals(
    pendingReport("stream", session, {
      op: "permission.upsert",
      request: { ...permission, sessionID: session },
      fresh: true,
    }),
    {
      stream: "stream",
      session,
      upsert: [{
        ...expected,
        kind: "permission",
        fresh: true,
        permissionKind: kind,
      }],
    },
  );
  assertEquals(
    pendingReport("stream", session, {
      op: "permission.upsert",
      request: { ...permission, sessionID: session },
      fresh: false,
    }),
    {
      stream: "stream",
      session,
      upsert: [{
        ...expected,
        kind: "permission",
        fresh: false,
        permissionKind: kind,
      }],
    },
  );
  const form = {
    id: "shared",
    directory: "/work",
    title: "Question",
    fields: [],
    fresh: false,
    presentation: "question" as const,
  };
  assertEquals(
    pendingReport("stream", session, {
      op: "form.upsert",
      request: { ...form, owner: { kind: "session", sessionID: session } },
    }),
    {
      stream: "stream",
      session,
      upsert: [{ ...form, kind: "form", owner: { kind: "session" } }],
    },
  );
  assertEquals(
    pendingReport("stream", session, {
      op: "question.upsert",
      request: { id: "shared", sessionID: session, questions: [] },
    }),
    {
      stream: "stream",
      session,
      upsert: [{ id: "shared", kind: "question", questions: [] }],
    },
  );
  assertEquals(
    pendingReport("stream", session, {
      op: "question.remove",
      requestID: "shared",
      sessionID: session,
    }),
    {
      stream: "stream",
      session,
      remove: ["shared"],
      view: "question",
    },
  );
  assertEquals(
    pendingReport("stream", session, {
      op: "form.remove",
      requestID: "shared",
    }),
    {
      stream: "stream",
      session,
      remove: ["shared"],
      view: "form",
    },
  );
  assertEquals(
    pendingReport("stream", session, {
      op: "permission.remove",
      requestID: "approval",
      sessionID: session,
    }),
    {
      stream: "stream",
      session,
      remove: ["approval"],
    },
  );
  assertEquals(
    pendingReport("stream", session, {
      op: "form.upsert",
      request: { ...form, owner: { kind: "location", directory: "/work" } },
    }),
    undefined,
  );
});

Deno.test("V2 notifies the keyed owner read for an unlocated request and admits it only with native location", async function testPendingLocation() {
  const requests: string[] = [];
  const unresolved: string[][] = [];
  const pending = new V2Pending(
    function noClient() {
      throw new Error("Unexpected native read");
    },
    function noIndex() {
      return undefined;
    },
    function changed(_id, op) {
      if (op.op === "permission.upsert") requests.push(op.request.id);
    },
    undefined,
    undefined,
    function needsLocation(id, op) {
      if (op.op === "permission.upsert") {
        unresolved.push([id, "permission", op.request.id]);
      }
    },
  );
  pending.acceptPermission(undefined, {
    id: "per",
    sessionID: "owner",
    action: "read",
    resources: ["file"],
  });
  assertEquals(unresolved, [["opcv2-owner", "permission", "per"]]);
  assertEquals(requests, []);
  pending.locateOwner("opcv2-owner", { directory: "/work" });
  assertEquals(requests, ["per"]);
  assertEquals(pending.viewIDs("opcv2-owner"), {
    permission: ["per"],
    question: [],
    form: [],
  });
  assertEquals(
    (await pending.permissions.listPermissions("opcv2-owner")).map(
      function request(row) {
        return row.id;
      },
    ),
    ["per"],
  );
});

Deno.test("native settlement retires reported requests before the owner's location is known", function testSettleUnlocated() {
  const operations: string[] = [];
  const pending = new V2Pending(
    function noClient() {
      throw new Error("Unexpected native read");
    },
    function noIndex() {
      return undefined;
    },
    function onLocated(_id, op) {
      operations.push(op.op);
    },
    undefined,
    undefined,
    function onUnlocated(_id, op) {
      operations.push(op.op);
    },
  );
  pending.acceptPermission(undefined, {
    id: "per",
    sessionID: "owner",
    action: "read",
    resources: ["file"],
  });
  pending.acceptForm(undefined, {
    id: "frm",
    sessionID: "owner",
    title: "Confirm",
    metadata: { kind: "question" },
    fields: [{ key: "q0", type: "string" }],
  });
  pending.settle("permission", "per", "owner");
  pending.settle("form", "frm", "owner");
  pending.locateOwner("opcv2-owner", { directory: "/work" });
  assertEquals(operations, [
    "permission.upsert",
    "question.upsert",
    "permission.remove",
    "question.remove",
  ]);
});

Deno.test("V2 reports retained stale forms without staling a newer live arrival", function testReportStaleForms() {
  const reports: [string, boolean][] = [];
  const pending = new V2Pending(function noClient() {
    throw new Error("Unexpected native read");
  }, function noIndex() {
    return undefined;
  }, function onChange(_id, op) {
    if (op.op === "form.upsert") {
      reports.push([op.request.id, op.request.fresh !== false]);
    }
  });
  for (const id of ["retained", "live"]) {
    pending.acceptForm({ directory: "/work" }, {
      id,
      sessionID: "owner",
      title: "Confirm",
      fields: [],
    });
  }
  pending.uncertain(new Set(["live"]));
  pending.uncertain(new Set(["live"]));
  assertEquals(reports, [["retained", true], ["live", true], [
    "retained",
    false,
  ]]);
});

Deno.test("V2 contract location forms report their real directory, freshness and removal without a session", async function contractLocationForm() {
  const reports: Omit<
    import("@otk/contract").LocationRequestsReport,
    "stream"
  >[] = [];
  const pending = new V2Pending(
    function noClient() {
      throw new Error("Unexpected native read");
    },
    function noIndex() {
      return undefined;
    },
    function noSession() {
      throw new Error("Global form routed as a session");
    },
    undefined,
    undefined,
    undefined,
    undefined,
    function onLocation(report) {
      reports.push(report);
    },
  );
  pending.acceptForm({ directory: "/work" }, {
    id: "global-form",
    sessionID: "global",
    title: "Confirm",
    fields: [],
  });
  const call = { signal: new AbortController().signal };
  const form = (await pending.contract.forms.list({
    workspace: { kind: "directory", path: "/work" },
  }, call)).items[0];
  assertEquals(form.owner, { kind: "location", directory: "/work" });
  assertEquals(form.ownerSessionID, undefined);
  pending.uncertain();
  pending.settle("form", "global-form", "global");
  assertEquals(reports, [
    { directory: "/work", upsert: [form] },
    { directory: "/work", upsert: [{ ...form, fresh: false }] },
    { directory: "/work", remove: ["global-form"] },
  ]);
});
