// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { HarnessSink } from "@otk/harness";
import type {
  ContentOp,
  ContentSession,
  HistoryAttachment,
  MessagePage,
} from "@otk/protocol";
import { startApplication } from "../../../application.ts";
import { register as registerRevert } from "../../../core/features/revert.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { startInstance } from "../../../core/service.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { WsClient } from "../../support/ws-client.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

const sessionID = "tstv1-revert-attachments";
const ref = { messageID: "boundary", partID: "file:0" };
const qualified = `otk-owner:${JSON.stringify(["other", ref.partID])}`;
const upload: HistoryAttachment["part"] = {
  kind: "file",
  source: "upload",
  name: "original.pdf",
  mime: "application/pdf",
  dataBase64: "JVBERi0xLjQK",
};
const event = {
  op: "session.revert",
  boundaryID: ref.messageID,
  messageIDs: [ref.messageID],
  files: [],
  prompt: {
    time: 1,
    mode: "normal",
    input: "remember this",
    parts: [
      { kind: "text", text: "remember this" },
      {
        kind: "file",
        source: "history",
        name: "original.pdf",
        mime: "application/pdf",
        size: 14,
        ...ref,
      },
    ],
  },
} satisfies ContentOp;

function eventWithPartID(partID: string): typeof event {
  return {
    ...event,
    prompt: {
      ...event.prompt,
      parts: event.prompt.parts.map((part) =>
        part.kind === "file" ? { ...part, partID } : part
      ),
    },
  };
}

function revertPage() {
  const page = fixturePage(sessionID);
  const { op: _op, ...revert } = event;
  page.session.revert = revert;
  page.catchup.push({ clock: page.clock, event });
  return page;
}

test("revert keeps raw attachment refs in a registry with no owner admission", async () => {
  const page = revertPage();
  const harness = stub({
    revert: { revert: () => Promise.resolve(page.session) },
  });
  const rpc = new RpcRegistry(harness, undefined);
  registerRevert(rpc, harness);
  assertStrictEquals(
    await rpc.dispatch("session.revert", {
      sessionID,
      messageID: ref.messageID,
    }),
    page.session,
  );
});

test("revert recall uses the admitted owner in effect, readback, early pages, snapshots, live events, replay and history.attachments", async () => {
  const page = revertPage();
  // Catchup may already have crossed the owner projection once.
  page.catchup.push({ clock: page.clock, event: eventWithPartID(qualified) });
  const receivedRefs: { messageID: string; partID: string }[][] = [];
  const other = stub({
    revert: { revert: () => Promise.resolve(page.session) },
    history: {
      entry: () => Promise.resolve(undefined),
      listHistory: () => Promise.resolve([]),
      attachment: () => Promise.resolve(upload),
      attachments: (refs) => {
        receivedRefs.push(refs);
        return Promise.resolve(
          refs.map((item) => ({ ref: item, part: upload })),
        );
      },
    },
  });
  let sink!: HarnessSink;
  const subscribed = Promise.withResolvers<void>();
  other.core.start = (value) => {
    sink = value;
    return Promise.resolve();
  };
  other.core.subscriptions = (_id, count) => {
    if (count === 1) subscribed.resolve();
  };
  other.core.getSession = () => Promise.resolve(page.session);
  other.core.listMessages = (_id, opts) => {
    opts.publish?.(page);
    return Promise.resolve(page);
  };
  other.core.snapshotMessages = () => Promise.resolve(page);
  const delta = {
    from: { clock: page.from, version: page.version },
    clock: page.clock,
    events: page.catchup,
  };
  other.core.resumeTranscript = () => delta;
  const host = stub();
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const owner = instances.add({ id: "other", kind: "stub" }, other);
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  const app = await startApplication(config, instances, config.state.path);
  const ws = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
  try {
    await startInstance(owner, app.index, app.ownership, app.connections);
    sink.connection("connected");
    assert(app.ownership.scope(owner.publication()).claim(sessionID));
    await ws.connect(page.session.directory, sessionID);
    ws.send({ t: "subscribe", sessionID });
    await subscribed.promise;
    sink.content(sessionID, event, page.clock);
    const live = await ws.wait((frame) =>
      frame.t === "content" && frame.event.op === "session.revert"
    );
    assert(live.t === "content");
    assertEquals(live.event, eventWithPartID(qualified));

    const { op: _op, ...revert } = eventWithPartID(qualified);
    const reverted = await ws.rpc<ContentSession>("session.revert", {
      sessionID,
      messageID: ref.messageID,
    });
    assertEquals(reverted.revert, revert);
    const recalled = reverted.revert?.prompt?.parts.find((part) =>
      part.kind === "file"
    );
    assert(recalled?.kind === "file" && recalled.source === "history");
    const attachments = await ws.rpc<{ items: HistoryAttachment[] }>(
      "history.attachments",
      { refs: [{ messageID: recalled.messageID, partID: recalled.partID }] },
    );
    assertEquals(attachments, {
      items: [{
        ref: { messageID: ref.messageID, partID: qualified },
        part: upload,
      }],
    });
    assertEquals(receivedRefs, [[ref]]);

    const rpc = app.connections.rpc;
    const reads = rpc.context.sessionReads;
    const target = rpc.context.sessionTarget(sessionID);
    assertEquals((await reads.getSession(sessionID)).revert, revert);
    assertEquals(
      (await reads.for(target).getSession(sessionID)).revert,
      revert,
    );
    const snapshots = await Promise.all([
      reads.snapshotMessages(sessionID, {}),
      reads.snapshotMessages(sessionID, {
        scope: { messageIDs: [ref.messageID], bodyOnly: true },
      }),
      reads.for(target).snapshotMessages!(sessionID, {}),
    ]);
    for (const snapshot of snapshots) {
      assertEquals(snapshot.session.revert, revert);
    }

    const newest = await ws.rpc<MessagePage>("session.messages", { sessionID });
    const early = await ws.wait((frame) =>
      frame.t === "load.chunk" && frame.data.kind === "message-page" &&
      frame.data.page !== null
    );
    assert(early.t === "load.chunk" && early.data.kind === "message-page");
    for (const published of [early.data.page, newest]) {
      assertEquals(published?.session.revert, revert);
      assertEquals(
        published?.catchup.map(({ clock, event }) => ({ clock, event })),
        page.catchup.map(({ clock }) => ({
          clock,
          event: eventWithPartID(qualified),
        })),
      );
    }
    const replay = reads.subscribedOwner(sessionID)?.resumeTranscript?.(
      sessionID,
      delta.from,
    );
    assertEquals(replay?.events, newest.catchup);
    assertStrictEquals(page.catchup[0].event, event);
    assertEquals(page.session.revert?.prompt, event.prompt);
  } finally {
    await ws.close();
    await app.stop();
  }
});
