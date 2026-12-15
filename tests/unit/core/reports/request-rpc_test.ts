// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { OtkDb } from "@otk/store";
import { register as forms } from "../../../../core/features/forms.ts";
import { register as permissions } from "../../../../core/features/permissions.ts";
import { register as questions } from "../../../../core/features/questions.ts";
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
