// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { IndexMetadata, MessagePage, ServerFrame } from "@otk/protocol";
import { InstanceDigest } from "../../../core/digest/runtime.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { cfg, fixture } from "../../support/config.ts";
import { coreBackendFixture } from "../../support/core-backend.ts";
import { test } from "../../support/resources.ts";
import { WsClient } from "../../support/ws-client.ts";

function indexPhase(entry: Pick<IndexMetadata, "deleted"> | undefined) {
  if (!entry) return "absent";
  return entry.deleted ? "tombstone" : "live";
}

test("tombstone restoration publishes after synchronous directory reopen commits", async function restoreAfterDirectoryReopen() {
  const f = await coreBackendFixture(await fixture());
  const id = f.session.id;
  const socket = new WsClient(f.url);
  await socket.connect(f.session.directory, id);
  const params = { sessionID: id, readOutcome: true };
  const initial = await socket.rpc<MessagePage>("session.messages", params);
  assertEquals(initial.items.map(({ id }) => id), ["message"]);
  const isRestore = (frame: ServerFrame) =>
    frame.t === "index.patch" &&
    frame.ops.some((op) =>
      op.op === "digest" && op.id === id && op.deleted === null &&
      op.revision === 2
    );
  try {
    assertEquals(
      f.app.index.applyDigest({
        id,
        revision: 1,
        summary: { state: "digesting", revision: 1 },
        turns: { upsert: {}, remove: [] },
        deleted: { at: 1, how: "provider" },
      }),
      true,
    );
    assert(f.app.index.getMetadata(id)?.deleted);
    await socket.rpc("prefs.get", {});

    const patch = Promise.withResolvers<void>();
    const listener = (data: { toString(): string }) => {
      if (isRestore(JSON.parse(data.toString()))) patch.resolve();
    };
    socket.ws.on("message", listener);
    try {
      assertEquals(
        f.app.index.applyDigest({
          id,
          revision: 2,
          summary: { state: "ready", revision: 2 },
          turns: { upsert: {}, remove: [] },
          deleted: null,
        }),
        true,
      );
      await patch.promise;
      const page = await socket.rpc<MessagePage>("session.messages", params);
      assertEquals(page.items.map(({ id }) => id), ["message"]);
      assertEquals(socket.frames.filter(isRestore).length, 1);
      assert(!f.app.index.getMetadata(id)?.deleted);
    } finally {
      socket.ws.off("message", listener);
    }
  } finally {
    await socket.close();
    await f.app.stop();
  }
});

test("InstanceDigest notifies deletionChanged across tombstone and restore transitions", function notifyRestoreTransition() {
  const config = cfg();
  const index = new IndexStore();
  const id = "queued-restore";
  index.upsert({
    id,
    directory: "/project",
    projectID: "project",
    title: "queued restore",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const native: [boolean, string][] = [];
  const digest = new InstanceDigest({ id: "host", digestStatePath: "." }, {
    provider: "opencode-v2-server",
    native: {
      serviceFile: "unused.json",
      db: "unused.db",
      requestms: 100,
      attachments: config.attachments,
    },
    policy: config.digest,
    deletionChanged(key, deleted) {
      native.push([deleted, indexPhase(index.getMetadata(key))]);
    },
  }, () => {});
  digest.bindIndex(index);
  const deliver = (revision: number, deleted: boolean) => {
    digest.bridge.options.publish({
      sessionID: id,
      revision,
      delta: {
        summary: { state: "ready", revision },
        turns: { upsert: {}, remove: [] },
        deleted: deleted ? { at: 2, how: "provider" } : null,
      },
    });
  };
  deliver(1, true);
  assertEquals(native, [[true, "tombstone"]]);
  deliver(2, false);
  assertEquals(native, [[true, "tombstone"], [false, "live"]]);
});
