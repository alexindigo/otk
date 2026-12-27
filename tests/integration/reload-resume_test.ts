// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { InboxReceiver } from "@otk/client";
import {
  type HeldMessageWindow,
  type LoadChunk,
  type MessageBodyDigest,
  type MessagePage,
  PROTOCOL_VERSION,
  type RequestRef,
  restoreKnownBodies,
  type RpcResult,
  type ServerFrame,
  type TranscriptDelta,
  type TranscriptPosition,
  transcriptPosition,
} from "@otk/protocol";
import { once } from "node:events";
import { start } from "../../main.ts";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import {
  nativePrompt,
  selectedNative,
  useNativeDiscovery,
} from "../support/native-testing.ts";
import { bounded, resources, test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

/** One page load, as a browser connects. */
async function loadPage(url: string, directory: string, sessionID: string) {
  const peer = new WsClient(url), clientID = crypto.randomUUID();
  await bounded("WebSocket opens", once(peer.ws, "open"), 30_000);
  const inbox = new InboxReceiver();
  peer.ws.on("message", (raw) => {
    const { credit } = inbox.receive(JSON.parse(raw.toString()));
    if (credit !== undefined) peer.send({ t: "inbox.applied", credit });
  });
  peer.send({
    t: "hello",
    protocol: PROTOCOL_VERSION,
    view: { epoch: 1, directory, selected: sessionID, crumbs: [], rows: [] },
    transcriptResume: true,
    socketHeartbeat: true,
    inboxFlow: true,
  });
  const welcome = await peer.wait((frame) => frame.t === "welcome");
  assert(welcome.t === "welcome" && welcome.transcriptBodyDigests);
  await peer.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  return {
    peer,
    async subscribe(
      from?: TranscriptPosition,
    ): Promise<TranscriptDelta | undefined> {
      peer.send({ t: "subscribe", sessionID, from });
      if (!from) return;
      const answer = await peer.wait((frame) =>
        frame.t === "transcript.resume" && frame.sessionID === sessionID
      ) as Extract<ServerFrame, { t: "transcript.resume" }>;
      return answer.delta;
    },
    async read(known?: MessageBodyDigest[]) {
      const ref: RequestRef = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window: welcome.requests.window.id,
      };
      peer.send({
        t: "request",
        ref,
        method: "session.messages",
        params: { sessionID, readOutcome: true, ...(known ? { known } : {}) },
      });
      const frame = await peer.wait((frame) =>
        (frame.t === "request.result" || frame.t === "request.rejected") &&
        frame.ref.key === ref.key
      );
      assert(
        frame.t === "request.result" && frame.outcome.ok,
        JSON.stringify(frame),
      );
      const page = frame.outcome.result as RpcResult<"session.messages">;
      assert("sessionID" in page, JSON.stringify(page));
      const chunks = peer.frames.filter((frame): frame is LoadChunk =>
        frame.t === "load.chunk" && frame.request.key === ref.key
      );
      const held = chunks.flatMap(({ data }) =>
        data.kind === "message-page" && data.held ? [data.held] : []
      );
      return { page: page as MessagePage, held: held[0] as HeldMessageWindow };
    },
  };
}

test("a reloaded page receives missed changes, and after a restart only bodies it lacks", async () => {
  const fake = new FakeLlm();
  const oc = await selectedNative(fake);
  await useNativeDiscovery(oc);
  const { id } = await oc.createSession("Reload resume");
  const settings = cfg();
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = join(oc.root, "reload-resume");
  settings.harness.type = oc.kind;
  settings.harness.url = oc.url;
  settings.harness.db = oc.db;
  const first = await start(settings);
  const stopFirst = resources().defer("first application", () => first.stop());
  const port = first.server.addr.port;
  const url = `http://127.0.0.1:${port}`;

  let page = await loadPage(url, oc.directory, id);
  await page.subscribe();
  await page.read();
  fake.queue({ chunks: ["First reply"] });
  await nativePrompt(oc, id, "First prompt");
  await page.peer.wait((frame) =>
    frame.t === "content" && frame.sessionID === id &&
    frame.event.op === "message.upsert" &&
    frame.event.message.role === "assistant"
  );
  const { page: seen } = await page.read([]);
  assert(seen.items.length >= 2);
  assertEquals(
    seen.bodies?.map(([id]) => id),
    seen.items.map(({ id }) => id),
  );
  const from = transcriptPosition(seen);
  assert(from);

  // The page goes away, and another turn happens before it is back.
  await page.peer.close();
  fake.queue({ chunks: ["Reply while away"] });
  await nativePrompt(oc, id, "Prompt while away");
  page = await loadPage(url, oc.directory, id);
  const missed = await page.subscribe(from);
  assert(missed, "the server kept the changes this page missed");
  assertEquals(missed.from, from);
  assertEquals(
    missed.events.map(({ clock }) => clock.seq),
    missed.events.map((_, i) => from.clock.seq + 1 + i),
  );
  assert(
    missed.events.some(({ event }) =>
      event.op === "message.upsert" &&
      !seen.items.some((item) => item.id === event.message.id)
    ),
  );
  assertEquals(
    page.peer.frames.filter((frame) => frame.t === "load.chunk"),
    [],
  );

  // Named bodies stay home; the new turn is sent whole.
  const { page: update } = await page.read(seen.bodies);
  assert(update.items.length > 0);
  assert(update.items.length < update.bodies!.length);
  const held = new Map(seen.items.map((item) => [item.id, item]));
  const restored = restoreKnownBodies(
    update.items,
    update.bodies,
    (id) => held.get(id),
  );
  const { page: whole } = await page.read();
  assertEquals(whole.bodies, undefined);
  assertEquals(restored, whole.items);
  const settled = transcriptPosition(whole);
  assert(settled);

  // A restarted OTK has no log to resume from, but recognizes every body.
  await page.peer.close();
  await stopFirst();
  const second = await start({
    ...settings,
    server: { ...settings.server, port },
  });
  resources().defer("restarted application", () => second.stop());
  page = await loadPage(url, oc.directory, id);
  assertEquals(await page.subscribe(settled), undefined);
  const after = await page.read(update.bodies);
  assertEquals(after.page.items, []);
  assertEquals(after.page.bodies, update.bodies);
  assertEquals(after.held?.items, []);
  assert(after.held.bodies!.length > 0);
});
