// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/wait-for.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";
import { assert, assertEquals } from "@std/assert";
import type { MessagePolicy } from "../native-policies.ts";
import { sourceRef } from "../native-source.ts";
import type { V2Pending } from "../pending.ts";

const policy: MessagePolicy = {
  bridgepages: 4,
  prefetchms: 1000,
  prefetchbytes: 100000,
  coolms: 1000,
  preloadms: 1000,
  concurrency: 2,
  replayops: 128,
  replaybytes: 1048576,
  recoveryconcurrency: 2,
  recoverypending: 32,
  retryms: 100,
};
const sid = "opcv2-ses_fixture", location = { directory: "/repo" };

for (const kind of ["question", "permission"] as const) {
  test(`V2 ${kind} first observed in an inventory keeps its facts through settlement`, async () => {
    const bodyReads: string[] = [];
    let seedingSession = true;
    const session = {
      id: "ses_fixture",
      projectID: "project",
      location,
      time: { created: 1, updated: 1 },
    };
    const {
      host: { core, native: { transcript, pending }, capabilities },
      frame,
    } = await hostedTranscript(
      function observeNativeRead(path) {
        if (path === "/api/session") {
          return Response.json({ data: [session], cursor: {} });
        }
        if (path === "/api/session/ses_fixture") {
          return Response.json({ data: session });
        }
        if (seedingSession && path === "/api/session/ses_fixture/message") {
          return Response.json({ data: [], cursor: {} });
        }
        if (path.startsWith("/api/session/ses_fixture/message")) {
          bodyReads.push(path);
        }
        return undefined;
      },
      {},
      policy,
    );
    const { requests } = transcript;
    const source = capabilities.source!;
    const text = kind === "question"
      ? "Keep this question from the inventory"
      : "Keep this permission from the inventory";
    try {
      const inventory = await core.listSessions({
        directory: location.directory,
      });
      seedingSession = false;
      assertEquals(inventory.items.map(({ id }) => id), [sid]);
      await transcript.event({
        type: "session.step.started",
        durable: { seq: 20, aggregateID: "ses_fixture" },
        data: { sessionID: "ses_fixture" },
      });
      // No live ask: the inventory is the only observation before settlement.
      if (kind === "question") {
        pending.replaceForms(
          location,
          [{
            id: "frm_1",
            sessionID: "ses_fixture",
            title: "Startup",
            metadata: { kind: "question" },
            fields: [{
              key: "q0",
              type: "string",
              title: "Startup",
              description: text,
            }],
          }] as unknown as Parameters<V2Pending["replaceForms"]>[1],
        );
        frame({
          type: "form.cancelled",
          created: 2,
          data: { sessionID: "ses_fixture", id: "frm_1" },
        });
      } else {
        pending.replacePermissions(
          location,
          [{
            id: "per_1",
            sessionID: "ses_fixture",
            action: "read",
            resources: ["README.md"],
            message: text,
          }] as unknown as Parameters<V2Pending["replacePermissions"]>[1],
        );
        frame({
          type: "permission.replied",
          created: 2,
          data: {
            sessionID: "ses_fixture",
            requestID: "per_1",
            reply: "reject",
          },
        });
      }
      const requestID = kind === "question" ? "frm_1" : "per_1";
      await waitFor(
        () => requests.get(sid, requestID),
        (row) => row?.outcome !== undefined,
      );
      const view = await source.getSource(
        sid,
        sourceRef({
          origin: "request",
          id: kind === "question" ? "frm_1" : "per_1",
          path: "",
        }),
        new AbortController().signal,
      );
      assert(view.preview.includes(text), view.preview);
      const settled = structuredClone(await requests.get(sid, requestID));
      assert(settled?.outcome);
      assertEquals(settled.position, { after: 20, rank: 1, basis: "stream" });
      const positioned = await requests.page(sid, undefined, 10, "sequence");
      assertEquals(positioned.map((row) => [row.id, row.sourceOrder]), [
        [`request:${requestID}`, 20.5],
      ]);
      // Exercise the real event dispatcher, not just the retention leaf.
      for (const duplicate of [1, 2]) {
        const request = {
          ...settled.request,
          id: requestID,
          sessionID: "ses_fixture",
          late: duplicate,
        };
        await transcript.event(
          kind === "question"
            ? { type: "form.created", created: 50, data: { form: request } }
            : { type: "permission.asked", created: 50, data: request },
        );
        assertEquals(
          await requests.get(sid, requestID),
          settled,
          "Late native facts cannot replace settled outcome, facts or position",
        );
        assertEquals(
          await requests.page(sid, undefined, 10, "sequence"),
          positioned,
        );
        assertEquals(
          await source.getSource(
            sid,
            sourceRef({
              origin: "request",
              id: requestID,
              path: "",
            }),
            new AbortController().signal,
          ),
          view,
        );
      }
      // The inventory admission leaf shares that same settled barrier.
      await requests.observe({
        id: kind === "question" ? "frm_1" : "per_1",
        sessionID: sid,
        request: { late: true },
      });
      const after = await requests.get(
        sid,
        kind === "question" ? "frm_1" : "per_1",
      );
      assert(after?.outcome);
      assert(!JSON.stringify(after.request).includes("late"));
      assertEquals(bodyReads, []);
    } finally {
      await core.stop();
    }
  });

  test(`V2 ${kind} native facts refresh before settlement and admit a distinct identity`, async () => {
    const { host: { core, native: { transcript } } } = await hostedTranscript(
      () => undefined,
      {},
      policy,
    );
    const { requests } = transcript;
    try {
      const requestID = kind === "question" ? "frm_pending" : "per_pending";
      for (const revision of [1, 2]) {
        const request = { id: requestID, sessionID: "ses_fixture", revision };
        await transcript.event(
          kind === "question"
            ? { type: "form.created", data: { form: request } }
            : { type: "permission.asked", data: request },
        );
        const stored = await requests.get(sid, requestID);
        assertEquals(stored?.request, request);
        assertEquals(stored?.outcome, undefined);
      }
      const request = { id: requestID + "_new", sessionID: "ses_fixture" };
      await transcript.event(
        kind === "question"
          ? { type: "form.created", data: { form: request } }
          : { type: "permission.asked", data: request },
      );
      assertEquals((await requests.get(sid, request.id))?.request, request);
      assertEquals((await requests.get(sid, requestID))?.request?.revision, 2);
    } finally {
      await core.stop();
    }
  });
}

for (const listed of [true, false]) {
  test(`V2 retention ${listed ? "protects the requests the runtime still lists" : "protects every unsettled request until all locations have listed theirs"}`, async () => {
    const waiting = {
      id: "per_wait",
      sessionID: "ses_fixture",
      action: "read",
      resources: ["README.md"],
    };
    const { host: { native: { transcript, pending } } } =
      await hostedTranscript(
        function observeNativeRead(path) {
          if (path === "/api/permission/request") {
            return listed
              ? Response.json({ location, data: [waiting] })
              : new Response(null, { status: 500 });
          }
          if (path === "/api/form") {
            return Response.json({ location, data: [] });
          }
          return undefined;
        },
        {},
        policy,
        undefined,
        [location],
      );
    const protects = transcript.options.requestWaiting!;
    assertEquals(pending.waiting("per_wait"), listed);
    assertEquals(protects("per_wait"), true);
    assertEquals(protects("per_gone"), !listed);
    if (!listed) return;
    pending.settle("permission", "per_wait", "ses_fixture");
    assertEquals(protects("per_wait"), false);
    pending.acceptPermission(undefined, { ...waiting, id: "per_unlocated" });
    assertEquals(protects("per_unlocated"), true);
  });
}
