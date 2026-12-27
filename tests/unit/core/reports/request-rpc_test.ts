// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ReportPort, SessionID } from "@otk/contract";
import { OtkDb, permissionMigrations, PermissionStore } from "@otk/store";
import { PermissionFeature } from "../../../../core/features/approvals.ts";
import { register as forms } from "../../../../core/features/forms.ts";
import { register as permissions } from "../../../../core/features/permissions.ts";
import { register as questions } from "../../../../core/features/questions.ts";
import { InstanceRegistry } from "../../../../core/instances.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import { hostContractAdapter } from "../../../../core/reports/host.ts";
import { reportedPermissions } from "../../../../core/reports/reads.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import { RpcRegistry } from "../../../../core/ws/registry.ts";

Deno.test("the browser RPC registry serves descendant report views without native pending-list or write ports", async function testRequestRpc() {
  const root = "tstv1-root" as SessionID;
  const child = "tstv1-child" as SessionID;
  const index = new IndexStore();
  const calls: string[] = [];
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        start() {
          report.status({
            capabilities: ["permissions.feed", "questions.feed", "forms.feed"],
          });
          const { stream } = report.open({});
          report.sessions({ stream, upsert: [{ id: root }] });
          report.requests({
            stream,
            session: child,
            upsert: [
              { id: "per_route", kind: "permission" },
              { id: "frm_route", kind: "question" },
              { id: "frm_route", kind: "form" },
            ],
          });
          return Promise.resolve({});
        },
        stop() {
          return Promise.resolve({});
        },
        retire() {
          return Promise.resolve({});
        },
        sessions: {
          get({ id }) {
            calls.push(id);
            return Promise.resolve({
              session: {
                id,
                parentID: root,
                workspace: { kind: "directory", path: "/work" },
              },
            });
          },
          identities() {
            throw new Error("unexpected identities");
          },
          list() {
            throw new Error("unexpected inventory");
          },
          children() {
            throw new Error("unexpected children inventory");
          },
        },
        messages: {
          list() {
            throw new Error("unexpected messages");
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment: { id: "place", epoch: 1, facets: {} },
    settings: {},
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  const rpc = new RpcRegistry(harness, {} as OtkDb);
  forms(rpc, harness);
  permissions(rpc, harness);
  questions(rpc, harness);
  assertEquals(rpc.methods().sort(), [
    "form.list",
    "permission.list",
    "question.list",
  ]);
  const admitted = Promise.withResolvers<void>();
  const stop = index.observeTopology(function admittedChild(id) {
    if (id === child) admitted.resolve();
  });
  try {
    await harness.core.start({
      index,
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert(row) {
        index.upsertMetadata(row);
      },
    });
    await admitted.promise;
    assertEquals(
      reportedPermissions(harness.core, root)?.map(function request(row) {
        return row.id;
      }),
      ["per_route"],
    );
    for (
      const [method, expected] of [["permission.list", "per_route"], [
        "question.list",
        "frm_route",
      ], ["form.list", "frm_route"]]
    ) {
      const rows = await rpc.dispatch(method, { sessionID: root }) as {
        id: string;
      }[];
      assertEquals(
        rows.map(function id(row) {
          return row.id;
        }),
        [expected],
      );
    }
    assertEquals(calls, [child]);
  } finally {
    stop();
    await harness.core.stop();
  }
});

Deno.test("global form.list returns reported forms on a report-only host without a forms port", async function testGlobalReportedForms() {
  const s1 = "tstv1-form-1" as SessionID;
  const s2 = "tstv1-form-2" as SessionID;
  const index = new IndexStore();
  const harness = hostContractAdapter({
    adapter(report) {
      return {
        start() {
          report.status({ capabilities: ["forms.feed"] });
          const { stream } = report.open({});
          report.sessions({
            stream,
            upsert: [
              { id: s1, workspace: { kind: "directory", path: "/work" } },
              { id: s2, workspace: { kind: "directory", path: "/other" } },
            ],
          });
          report.requests({
            stream,
            session: s1,
            upsert: [{
              id: "frm_work",
              kind: "form",
              directory: "/work",
              title: "Work form",
            }],
          });
          report.requests({
            stream,
            session: s2,
            upsert: [{
              id: "frm_other",
              kind: "form",
              directory: "/other",
              title: "Other form",
            }],
          });
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.reject(new Error("unexpected get")),
          identities: () => Promise.reject(new Error("unexpected identities")),
          list: () => Promise.reject(new Error("unexpected list")),
          children: () => Promise.reject(new Error("unexpected children")),
        },
        messages: {
          list: () => Promise.reject(new Error("unexpected messages")),
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment: { id: "place", epoch: 1, facets: {} },
    settings: {},
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  const rpc = new RpcRegistry(harness, {} as OtkDb);
  forms(rpc, harness);
  try {
    await harness.core.start({
      index,
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert(row) {
        index.upsertMetadata(row);
      },
    });
    const all = await rpc.dispatch("form.list", {}) as { id: string }[];
    assertEquals(all.map((row) => row.id).sort(), ["frm_other", "frm_work"]);
    const filtered = await rpc.dispatch("form.list", {
      directory: "/work",
    }) as { id: string }[];
    assertEquals(filtered.map((row) => row.id), ["frm_work"]);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("permission.list and question.list pull uncovered sessions and reuse retained views once covered", async function testUncoveredRequestPulls() {
  const uncovered = "tstv1-uncovered" as SessionID;
  const uncoveredChild = "tstv1-uncovered-child" as SessionID;
  const index = new IndexStore();
  let permissionPulls = 0;
  const questionPulls: string[] = [];
  let reportPort!: ReportPort;
  let stream!: string;
  const harness = hostContractAdapter({
    adapter(report) {
      reportPort = report;
      return {
        start() {
          report.status({
            capabilities: [
              "permissions.list",
              "permissions.reply",
              "questions.list",
              "questions.answer",
            ],
          });
          stream = report.open({}).stream;
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.reject(new Error("unexpected get")),
          identities: () => Promise.reject(new Error("unexpected identities")),
          list: () => Promise.reject(new Error("unexpected list")),
          children: () => Promise.reject(new Error("unexpected children")),
        },
        messages: {
          list: () => Promise.reject(new Error("unexpected messages")),
        },
        capabilities: {
          permissions: {
            list({ id }) {
              permissionPulls++;
              return Promise.resolve({
                items: id === uncovered
                  ? [{ id: "per_pull", kind: "permission" }]
                  : id === uncoveredChild
                  ? [{ id: "per_child", kind: "permission" }]
                  : [],
              });
            },
            reply: () => Promise.resolve({}),
          },
          questions: {
            list({ id }) {
              questionPulls.push(id);
              return Promise.resolve({
                items: id === uncovered
                  ? [{ id: "q_pull", kind: "question" }]
                  : id === uncoveredChild
                  ? [{ id: "q_child", kind: "question" }]
                  : [],
              });
            },
            answer: () => Promise.resolve({}),
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment: { id: "place", epoch: 1, facets: {} },
    settings: {},
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  const rpc = new RpcRegistry(harness, {} as OtkDb);
  permissions(rpc, harness);
  questions(rpc, harness);
  try {
    await harness.core.start({
      index,
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert(row) {
        index.upsertMetadata(row);
      },
    });
    // Admit sessions after start so neither has current request coverage yet.
    reportPort.sessions({
      stream,
      upsert: [
        { id: uncovered, workspace: { kind: "directory", path: "/work" } },
        {
          id: uncoveredChild,
          parentID: uncovered,
          workspace: { kind: "directory", path: "/work" },
        },
      ],
    });
    const firstPerms = await rpc.dispatch("permission.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(firstPerms.map((row) => row.id).sort(), [
      "per_child",
      "per_pull",
    ]);
    assertEquals(permissionPulls, 2);

    const secondPerms = await rpc.dispatch("permission.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(secondPerms.map((row) => row.id).sort(), [
      "per_child",
      "per_pull",
    ]);
    assertEquals(permissionPulls, 2);

    const firstQuestions = await rpc.dispatch("question.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(firstQuestions.map((row) => row.id).sort(), [
      "q_child",
      "q_pull",
    ]);
    assertEquals(questionPulls.sort(), [uncovered, uncoveredChild]);

    // Descendant remains covered; second call does not re-pull uncoveredChild.
    questionPulls.length = 0;
    const secondQuestions = await rpc.dispatch("question.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(secondQuestions.map((row) => row.id).sort(), [
      "q_child",
      "q_pull",
    ]);
    assertEquals(questionPulls, [uncovered]);
  } finally {
    await harness.core.stop();
  }
});

Deno.test("approvals scan and manual reply fall back to native listPermissions until reported permission inventory is current", async function testApprovalsReportedFreshness() {
  const manual = "tstv1-manual" as SessionID;
  const auto = "tstv1-auto" as SessionID;
  const index = new IndexStore();
  const replied: string[] = [];
  let listCalls = 0;
  let reportPort!: ReportPort;
  let stream!: string;
  const pendingBySession = new Map<
    string,
    {
      id: string;
      kind: "permission";
      options: { id: string; label: string; kind: "allow_once" }[];
    }[]
  >([
    [manual, [{
      id: "per_manual",
      kind: "permission",
      options: [{ id: "once", label: "Allow once", kind: "allow_once" }],
    }]],
    [auto, [{
      id: "per_auto",
      kind: "permission",
      options: [{ id: "once", label: "Allow once", kind: "allow_once" }],
    }]],
  ]);
  const harness = hostContractAdapter({
    adapter(report) {
      reportPort = report;
      return {
        start() {
          report.status({
            capabilities: ["permissions.list", "permissions.reply"],
          });
          stream = report.open({}).stream;
          return Promise.resolve({});
        },
        stop: () => Promise.resolve({}),
        retire: () => Promise.resolve({}),
        sessions: {
          get: () => Promise.reject(new Error("unexpected get")),
          identities: () => Promise.reject(new Error("unexpected identities")),
          list: () => Promise.reject(new Error("unexpected list")),
          children: () => Promise.reject(new Error("unexpected children")),
        },
        messages: {
          list: () => Promise.reject(new Error("unexpected messages")),
        },
        capabilities: {
          permissions: {
            list({ id }) {
              listCalls++;
              return Promise.resolve({
                items: pendingBySession.get(id) ?? [],
              });
            },
            reply({ requestID }) {
              replied.push(requestID);
              for (const [sid, list] of pendingBySession) {
                pendingBySession.set(
                  sid,
                  list.filter((item) => item.id !== requestID),
                );
              }
              return Promise.resolve({});
            },
          },
        },
      };
    },
    registration: {
      kind: "test",
      sessionCodes: { mint: "tstv1", accept: ["tstv1"] },
    },
    environment: { id: "place", epoch: 1, facets: {} },
    settings: {},
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    bridgeDeps: { now: () => 10, diagnostic: () => {} },
  });
  const dir = await Deno.makeTempDir();
  const db = new OtkDb(dir, [permissionMigrations], { busyms: 0 });
  const store = new PermissionStore(db);
  const instances = new InstanceRegistry(
    { id: "host", kind: "test" },
    harness,
  );
  const feature = new PermissionFeature(
    store,
    index,
    harness.capabilities.permissions,
    instances,
  );
  try {
    await harness.core.start({
      index,
      connection() {},
      indexReset() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      indexUpsert(row) {
        index.upsertMetadata({ ...row, owner: "host" });
      },
    });
    // Admit both sessions AFTER start so no startup pull covered them yet.
    reportPort.sessions({
      stream,
      upsert: [
        { id: manual, workspace: { kind: "directory", path: "/work" } },
        { id: auto, workspace: { kind: "directory", path: "/work" } },
      ],
    });
    feature.instanceConnection("host", "connected");
    // Manual reply must fall back to listPermissions when bridge inventory is not current.
    await feature.reply({
      sessionID: manual,
      requestID: "per_manual",
      optionId: "once",
    });
    assertEquals(replied, ["per_manual"]);
    // Auto-approval scan must also fall back to listPermissions when bridge inventory is not current.
    store.setAuto(auto, true);
    for (let i = 0; i < 40 && !replied.includes("per_auto"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assertEquals(replied, ["per_manual", "per_auto"]);
    // Once inventory is current (after pull), a repeated scan does not pull again.
    const callsAfterAuto = listCalls;
    store.setAuto(auto, false);
    store.setAuto(auto, true);
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(listCalls, callsAfterAuto);
  } finally {
    feature.close();
    await harness.core.stop();
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
