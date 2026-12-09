// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { MessagePage } from "@otk/protocol";
import {
  OtkDb,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  Projects,
  projectsMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import {
  BrowserV2Native,
  seedBrowserSession,
} from "../support/browser-native.ts";
import { nativeVersion } from "../support/native.ts";
import { selectedNative } from "../support/native-testing.ts";
import { test } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

class HydrationPeer extends WsClient {
  override send(value: unknown): void {
    super.send(
      value && typeof value === "object" && "t" in value && value.t === "hello"
        ? { ...value, hydration: 1 }
        : value,
    );
  }
}

test(`native ${nativeVersion}: negotiated head carries cold Inbox ownership and continues through ordinary older pages`, async () => {
  const oc = await selectedNative();
  const messages = Array.from({ length: 65 }, (_, n) => ({
    parts: [{ type: "text", text: `Seed ${n}` }],
  }));
  const seed = oc.kind === "opencode-v2-server" ? new BrowserV2Native(oc) : oc;
  const root = await oc.createSession("Existing root");
  const { id: sessionID } = await seedBrowserSession(seed, {
    title: "Previously unopened helper",
    parentID: root.id,
    messages,
  });
  let programID: string, taskID: string;
  const server = await SidecarTest.start(oc, {}, {
    beforeStart(statePath) {
      const db = new OtkDb(statePath, [
        projectsMigrations,
        tasksMigrations,
        programsMigrations,
      ], { busyms: 5000 });
      try {
        new Projects(db).add("local", oc.directory);
        const order = new ProjectOrderStore(db);
        const project = order.alias("local", oc.directory) ??
          order.create("local", oc.directory);
        const programs = new ProgramStore(db);
        programID = programs.create("local", "Committed program");
        programs.assign("local", project, programID);
        taskID =
          new Tasks(db).create(oc.directory, "Committed task", [root.id]).id;
      } finally {
        db.close();
      }
    },
  });
  const modern = new HydrationPeer(server.url),
    legacy = new WsClient(server.url);
  // No legacy preload or list acquisition ahead of this direct head read.
  await modern.connect(oc.directory, sessionID);
  assert(modern.frames.some((f) => f.t === "welcome" && f.hydration === 1));
  const head = await modern.rpc<MessagePage>("session.messages", { sessionID });
  assertEquals(head.items.length, 40);
  assertEquals(head.ancestors?.task?.id, taskID!);
  assertEquals(head.ancestors?.project?.id, oc.directory);
  assertEquals(head.ancestors?.program?.id, programID!);
  const authoritative = modern.frames.find((f) =>
    f.t === "load.chunk" && f.data.kind === "message-page" && !!f.data.page
  );
  assert(
    authoritative?.t === "load.chunk" &&
      authoritative.data.kind === "message-page",
  );
  assertEquals(authoritative.load.boundary, { kind: "page", limit: 40 });
  assertEquals(
    authoritative.data.page?.items.map((m) => m.id),
    head.items.map((m) => m.id),
  );
  assert(authoritative.data.page?.ancestors?.asOf);

  const all = head.items.map((m) => m.id);
  let before = head.older;
  for (const count of [10, 10, 5]) {
    assert(before);
    const older = await modern.rpc<MessagePage>("session.messages", {
      sessionID,
      before,
    });
    assertEquals(older.items.length, count);
    assertEquals(Object.hasOwn(older, "ancestors"), false);
    all.unshift(...older.items.map((m) => m.id));
    before = older.older;
  }
  assertEquals(before, null);
  assertEquals(new Set(all).size, 65);

  await legacy.connect(oc.directory, sessionID);
  assert(
    legacy.frames.some((f) =>
      f.t === "welcome" && !Object.hasOwn(f, "hydration")
    ),
  );
  const legacyHead = await legacy.rpc<MessagePage>("session.messages", {
    sessionID,
  });
  assertEquals(legacyHead.items.map((m) => m.id), all.slice(-10));
  assertEquals(Object.hasOwn(legacyHead, "ancestors"), false);
});
