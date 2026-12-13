// SPDX-License-Identifier: LGPL-3.0-only
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";
import { assert, assertEquals } from "@std/assert";
import { resources, test } from "../../../tests/support/resources.ts";
import { cfg } from "../../../tests/support/config.ts";
import { SessionIndex } from "@otk/harness";
import { OpencodeV1Adapter as Opencode1Adapter } from "../adapter.ts";
import type { Session } from "../types.ts";

test("explicit session deletion releases pending input and its attention without reply events", async () => {
  const root = await resources().tempDir("disposal-"), settings = cfg();
  settings.harness.db = root + "/missing.db";
  const index = new SessionIndex(), ready = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let barrier = Promise.withResolvers<void>();
  let marker = 0;
  const session = (id: string, parentID?: string): Session => ({
    id,
    parentID,
    directory: "/project",
    projectID: "p",
    title: id,
    time: { created: 1, updated: 2 },
  });
  const adapter = withTestReports(
    Opencode1Adapter,
    settings,
    testPublication(settings.messages),
    (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/global/health") {
        return Promise.resolve(Response.json({ version: "1" }));
      }
      if (path === "/experimental/session") {
        return Promise.resolve(
          Response.json([session("root"), session("child", "root")]),
        );
      }
      if (path === "/session/status") return Promise.resolve(Response.json({}));
      if (path === "/permission" || path === "/question" || path === "/agent") {
        return Promise.resolve(Response.json([]));
      }
      assertEquals(path, "/global/event");
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              init?.signal?.addEventListener(
                "abort",
                () => controller.close(),
                {
                  once: true,
                },
              );
              send("server.connected", {});
            },
          }),
        ),
      );
    },
  );
  function send(type: string, properties: object) {
    stream.enqueue(
      new TextEncoder().encode(
        `data: ${
          JSON.stringify({
            directory: "/project",
            payload: { type, properties },
          })
        }\n\n`,
      ),
    );
  }
  async function drain() {
    barrier = Promise.withResolvers<void>();
    send("session.status", {
      sessionID: "root",
      status: { type: "retry", attempt: ++marker, message: "barrier", next: 1 },
    });
    await barrier.promise;
  }
  try {
    await adapter.core.start({
      index,
      connection() {},
      indexReset: (entries) => index.reset(entries),
      indexUpsert(entry) {
        index.upsert(entry);
        if (entry.id === "opcv1-root" && entry.retry?.attempt === marker) {
          barrier.resolve();
        }
      },
      indexRemove: (id) => index.remove(id),
      content() {},
      bootstrapComplete: () => ready.resolve(),
      invalidate() {},
    });
    await ready.promise;
    send("permission.asked", {
      id: "permission",
      sessionID: "child",
      permission: "bash",
      patterns: ["*"],
      always: [],
      metadata: {},
    });
    send("question.asked", {
      id: "question",
      sessionID: "child",
      questions: [],
    });
    await drain();
    assertEquals(index.get("opcv1-root")?.attention.childPermissions, 1);
    send("session.deleted", { info: session("child", "root") });
    await drain();
    assertEquals(
      await adapter.capabilities.permissions!.listPermissions("opcv1-child"),
      [],
      "Deleted session still owns a pending request",
    );
    send("session.created", { info: session("child", "root") });
    await drain();
    assertEquals(index.get("opcv1-root")?.attention.childPermissions, 0);
    assertEquals(index.get("opcv1-root")?.attention.childQuestions, 0);
    assertEquals(index.get("opcv1-child")?.attention.permissions, 0);
    assertEquals(index.get("opcv1-child")?.attention.questions, 0);
    assert(index.get("opcv1-child"));
  } finally {
    await adapter.core.stop();
  }
});
