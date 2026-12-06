// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import type { AssistantMessage, SessionMetadata } from "@otk/protocol";
import {
  HeldTranscripts,
  heldTranscriptsMigrations,
  OtkDb,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import { HeldTranscriptWindow } from "../../../core/features/held-transcripts.ts";
import {
  InstanceRegistry,
  prefsOptions,
  RpcRegistry,
} from "../../../core/mod.ts";
import { startCore } from "../../../core/service.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { testPublication } from "../../support/transcript-publication.ts";
import { cfg, fixture } from "./support.ts";

for (const ending of ["idle", "digest deletion"] as const) {
  test(`core index terminal transition releases the held tail before ${ending} without an adapter end event`, async () => {
    const root = await fixture(), config = cfg();
    config.server.port = 0;
    config.auth.type = "none";
    const id = "tstv1-terminal", messageID = "reply", partID = "text";
    const session = {
      id,
      directory: root,
      projectID: "p",
      title: "Transcript",
      time: { created: 1, updated: 1 },
      archived: false,
    };
    const row: SessionMetadata = {
      ...session,
      timeCreated: 1,
      timeUpdated: 1,
      status: "busy",
      activityAuthority: "current",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    };
    const message: AssistantMessage = {
      id: messageID,
      sessionID: id,
      role: "assistant",
      time: { created: 1 },
      agent: "fixture",
      model: { provider: "fixture", model: "scripted" },
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [],
    };
    const publication = testPublication(config.messages);
    let sink!: HarnessSink;
    const harness: Harness = {
      core: {
        kind: "fixture",
        version: "1",
        start(target) {
          sink = target;
          publication.bind(target.content);
          return Promise.resolve();
        },
        stop() {
          publication.stop();
          return Promise.resolve();
        },
        subscriptions() {},
        getSession: () => Promise.resolve(session),
        createSession: () => Promise.resolve(session),
        identities: () => Promise.resolve([]),
        listChildren: () => Promise.resolve([]),
        listSessions: () =>
          Promise.resolve({ items: [], older: null, generation: "fixture" }),
        listMessages: (id) => Promise.resolve(fixturePage(id)),
      },
      capabilities: {},
    };
    const store = new OtkDb(root, [
      prefsMigrations,
      requestsMigrations,
      sessionOwnersMigrations,
      heldTranscriptsMigrations,
    ], { busyms: 5000 });
    const held = new HeldTranscriptWindow(new HeldTranscripts(store));
    const key = { instanceID: "standalone", sessionID: id };
    const order: string[] = [];
    const app = await startCore({
      cfg: config,
      instances: InstanceRegistry.standalone(harness, publication),
      store,
      prefs: new Prefs(store, prefsOptions),
      rpc: new RpcRegistry(harness, store),
      staticRoot: root,
      heldTranscripts: held,
      sources: [{
        listen: () => () => {},
        content(sessionID, event) {
          if (sessionID !== id || event.op !== "part.blocks") return;
          assert(JSON.stringify(event.blocks).includes("held tail"));
          assert(JSON.stringify(held.messages(key)).includes("held tail"));
          order.push("tail");
        },
      }],
    });
    try {
      publication.subscriptions(id, 1);
      publication.publish(id, { op: "message.upsert", message });
      publication.publish(id, {
        op: "part.upsert",
        messageID,
        part: publication.open(id, messageID, {
          id: partID,
          kind: "text",
          synthetic: false,
        }, ""),
      });
      assert(publication.append(id, messageID, partID, "held tail"));
      // Cold idle and stale idle carry no terminal authority for this stream.
      sink.indexUpsert({ ...row, status: "idle" });
      sink.indexUpsert(row);
      sink.indexUpsert({ ...row, status: "idle", activityAuthority: "stale" });
      assertEquals(order, []);
      app.index.flush();
      const unobserve = app.index.observe((entry) => {
        if (entry.id === id) order.push("terminal index observation");
      });
      const unlisten = app.index.listen((frame) => {
        if (frame.t === "index.patch") order.push("terminal wire frame");
      });
      try {
        if (ending === "idle") sink.indexUpsert({ ...row, status: "idle" });
        else {
          assert(
            sink.index?.applyDigest({
              id,
              revision: 1,
              summary: { state: "ready", revision: 1 },
              turns: { upsert: {}, remove: [] },
              deleted: { at: 2, how: "provider" },
            }),
          );
          assertEquals(held.messages(key), []);
          assertEquals(publication.source(partID, id, messageID), undefined);
        }
        app.index.flush();
        assertEquals(order, [
          "tail",
          "terminal index observation",
          "terminal wire frame",
        ]);
      } finally {
        unobserve();
        unlisten();
      }
    } finally {
      await app.stop();
    }
  });
}
