// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { OtkDb } from "@otk/store";
import { register as forms } from "../../../../core/features/forms.ts";
import { register as permissions } from "../../../../core/features/permissions.ts";
import { register as questions } from "../../../../core/features/questions.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import { hostContractAdapter } from "../../../../core/reports/host.ts";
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
    registration: { kind: "test" },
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
    registration: { kind: "test" },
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
  const index = new IndexStore();
  let permissionPulls = 0;
  let questionPulls = 0;
  const harness = hostContractAdapter({
    adapter(report) {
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
                  : [],
              });
            },
            reply: () => Promise.resolve({}),
          },
          questions: {
            list({ id }) {
              questionPulls++;
              return Promise.resolve({
                items: id === uncovered
                  ? [{ id: "q_pull", kind: "question" }]
                  : [],
              });
            },
            answer: () => Promise.resolve({}),
          },
        },
      };
    },
    registration: { kind: "test" },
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
    const firstPerms = await rpc.dispatch("permission.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(firstPerms.map((row) => row.id), ["per_pull"]);
    assertEquals(permissionPulls, 1);

    const secondPerms = await rpc.dispatch("permission.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(secondPerms.map((row) => row.id), ["per_pull"]);
    assertEquals(permissionPulls, 1);

    const firstQuestions = await rpc.dispatch("question.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(firstQuestions.map((row) => row.id), ["q_pull"]);
    assertEquals(questionPulls, 1);

    const secondQuestions = await rpc.dispatch("question.list", {
      sessionID: uncovered,
    }) as { id: string }[];
    assertEquals(secondQuestions.map((row) => row.id), ["q_pull"]);
    assertEquals(questionPulls, 1);
  } finally {
    await harness.core.stop();
  }
});
