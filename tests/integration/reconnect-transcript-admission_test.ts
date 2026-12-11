// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { InboxReceiver } from "@otk/client";
import {
  canonicalRequest,
  PROTOCOL_VERSION,
  requestFingerprint,
  type RequestRef,
  type RpcResult,
  transcriptPosition,
  type ViewLease,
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

function newest(sessionID: string) {
  return { sessionID, readOutcome: true } as const;
}

async function openPeer(url: string, view: ViewLease) {
  const peer = new WsClient(url);
  await bounded("WebSocket opens", once(peer.ws, "open"), 30_000);
  const inbox = new InboxReceiver();
  peer.ws.on("message", (raw) => {
    const { credit } = inbox.receive(JSON.parse(raw.toString()));
    if (credit !== undefined) peer.send({ t: "inbox.applied", credit });
  });
  // The browser negotiates replay and Inbox credit, but not scoped hydration.
  peer.send({
    t: "hello",
    protocol: PROTOCOL_VERSION,
    view,
    transcriptResume: true,
    socketHeartbeat: true,
    inboxFlow: true,
  });
  const welcome = await peer.wait((frame) => frame.t === "welcome");
  assert(welcome.t === "welcome");
  assert(welcome.transcriptResume && welcome.transcriptReadOutcomes);
  assertEquals(welcome.hydration, undefined);
  await peer.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  return {
    peer,
    welcome,
    read(clientID: string, sessionID: string): RequestRef {
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window: welcome.requests.window.id,
      };
      peer.send({
        t: "request",
        ref,
        method: "session.messages",
        params: newest(sessionID),
      });
      return ref;
    },
  };
}

async function page(peer: WsClient, ref: RequestRef, sessionID: string) {
  const frame = await peer.wait((frame) =>
    (frame.t === "request.result" || frame.t === "request.rejected") &&
    frame.ref.key === ref.key
  );
  assert(
    frame.t === "request.result" && frame.outcome.ok,
    JSON.stringify(frame),
  );
  assertEquals(frame.ref, ref);
  peer.send({ t: "request.received", refs: [{ ref, seq: frame.seq }] });
  const result = frame.outcome.result as RpcResult<"session.messages">;
  assert("sessionID" in result, JSON.stringify(result));
  assertEquals(result.sessionID, sessionID);
  return result;
}

test("same-page reconnect admits the newest transcript ahead of queued background reads after a late view", async () => {
  const fake = new FakeLlm();
  const oc = await selectedNative(fake);
  await useNativeDiscovery(oc);
  const [selected, earlier, held, queuedOne, queuedTwo] = await Promise.all(
    [
      "Selected",
      "Already accepted",
      "Held background",
      "Queued one",
      "Queued two",
    ].map((title) => oc.createSession(title)),
  );
  const settings = cfg();
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = join(oc.root, "reconnect-admission");
  settings.harness.type = oc.kind;
  settings.harness.url = oc.url;
  settings.harness.db = oc.db;
  settings.requests.maxpending = 1;
  const clientID = crypto.randomUUID();
  const selectedView = {
    epoch: 1,
    directory: oc.directory,
    selected: selected.id,
    crumbs: [],
    rows: [],
  };

  const first = await start(settings);
  const stopFirst = resources().defer(
    "original application",
    () => first.stop(),
  );
  const port = first.server.addr.port;
  const url = `http://127.0.0.1:${port}`;
  const old = await openPeer(url, selectedView);
  old.peer.send({ t: "subscribe", sessionID: selected.id });
  const baseline = await page(
    old.peer,
    old.read(clientID, selected.id),
    selected.id,
  );
  await old.peer.wait((frame) => frame.t === "view.ready" && frame.epoch === 1);
  old.peer.send({ t: "view.settled", epoch: 1, sessionID: selected.id });
  fake.queue({ chunks: ["Native reply before the restart"] });
  await nativePrompt(oc, selected.id, "Establish a live transcript position");
  await old.peer.wait((frame) =>
    frame.t === "content" && frame.sessionID === selected.id &&
    frame.clock?.epoch === baseline.clock.epoch && frame.clock.seq > 0
  );
  const beforeRestart = await page(
    old.peer,
    old.read(clientID, selected.id),
    selected.id,
  );
  const from = transcriptPosition(beforeRestart);
  assert(from && from.clock.seq > 0);
  const assistant = beforeRestart.items.find((item) =>
    item.role === "assistant"
  );
  assert(assistant);
  await old.peer.close();
  await stopFirst();

  // Replace the sidecar at the same origin, retaining native sessions and the
  // page's client identity and cursor, but not the producer's in-memory clock.
  const app = await start({
    ...settings,
    server: { ...settings.server, port },
  });
  resources().defer("replacement application", () => app.stop());
  const releaseHead = Promise.withResolvers<void>();
  const releaseTail = Promise.withResolvers<void>();
  const heldAtServer = Promise.withResolvers<void>();
  const refillAtServer = Promise.withResolvers<void>();
  const older = [held, queuedOne, queuedTwo];
  const inputs = new Map(
    [...older, selected].map(({ id }) => [canonicalRequest(newest(id)), id]),
  );
  const ingress: string[] = [];
  app.requests.options.fingerprint = async (input) => {
    const sessionID = inputs.get(input);
    if (sessionID) ingress.push(sessionID);
    if (sessionID === held.id) {
      heldAtServer.resolve();
      await releaseHead.promise;
    } else if (sessionID === queuedOne.id) {
      // Keep a later background preparation pending during the first grant.
      // Otherwise several FIFO preparations can finish in the same pump turn,
      // masking the ingress queue behind a correctly prioritized read pump.
      await releaseTail.promise;
    } else if (sessionID === selected.id) refillAtServer.resolve();
    return await requestFingerprint(input);
  };

  try {
    const next = await openPeer(url, {
      ...selectedView,
      epoch: 2,
      selected: undefined,
    });
    const { peer } = next;
    assert(next.welcome.sidecar.instance !== old.welcome.sidecar.instance);
    await peer.wait((frame) => frame.t === "view.ready" && frame.epoch === 2);
    peer.send({ t: "subscribe", sessionID: selected.id, from });
    const miss = await peer.wait((frame) => frame.t === "transcript.resume");
    assertEquals(miss, { t: "transcript.resume", sessionID: selected.id });

    const already = next.read(clientID, earlier.id);
    await page(peer, already, earlier.id);
    const queued = older.map(({ id }) => next.read(clientID, id));
    await bounded(
      "oldest background fingerprint entered",
      heldAtServer.promise,
    );
    const refill = next.read(clientID, selected.id);
    await bounded(
      "selected request reached ingress before view",
      refillAtServer.promise,
    );
    assertEquals(ingress, [...older.map(({ id }) => id), selected.id]);

    peer.send({ t: "view", ...selectedView, epoch: 3 });
    await peer.wait((frame) => frame.t === "view.ready" && frame.epoch === 3);
    const accepted = () =>
      peer.frames.filter((frame) => frame.t === "request.accepted");
    const beforeRelease = accepted().map(({ ref }) => ref.key);
    const selectedSettledBeforeRelease = peer.frames.some((frame) =>
      frame.t === "request.result" && frame.ref.key === refill.key
    );
    assertEquals(
      beforeRelease.filter((key) => queued.some((ref) => ref.key === key)),
      [],
    );
    releaseHead.resolve();
    await peer.wait((frame) =>
      frame.t === "request.accepted" && frame.ref.key !== already.key
    );
    releaseTail.resolve();

    const [refilled] = await Promise.all([
      page(peer, refill, selected.id).then((result) => {
        peer.send({ t: "view.settled", epoch: 3, sessionID: selected.id });
        return result;
      }),
      ...queued.map((ref, i) => page(peer, ref, older[i].id)),
    ]);
    assert(refilled.items.some((item) => item.id === assistant.id));
    assert(refilled.clock.epoch !== from.clock.epoch);

    const demand = [already, ...queued, refill];
    const keys = demand.map(({ key }) => key).sort();
    const admissions = accepted();
    const results = peer.frames.filter((frame) => frame.t === "request.result");
    const refusals = peer.frames.filter((frame) =>
      frame.t === "request.rejected"
    );
    assertEquals(admissions.map(({ ref }) => ref.key).sort(), keys);
    assertEquals(admissions.filter((frame) => frame.replayed), []);
    assertEquals(results.map(({ ref }) => ref.key).sort(), keys);
    assertEquals(refusals, []);
    assertEquals(
      old.peer.frames.filter((frame) => frame.t === "request.rejected"),
      [],
    );

    const labels = new Map([
      [already.key, "already-accepted"],
      [refill.key, "selected"],
      ...queued.map(({ key }, i) => [key, `background-${i + 1}`] as const),
    ]);
    const order = admissions.map(({ ref }) => labels.get(ref.key));
    const compared = order.filter((label) => label !== "already-accepted");
    assertEquals(
      compared.indexOf("selected"),
      0,
      JSON.stringify({
        admissionOrder: order,
        queuedBackgroundAhead: compared.indexOf("selected"),
        beforeRelease: beforeRelease.map((key) => labels.get(key)),
        selectedSettledBeforeRelease,
        admissions: admissions.length,
        results: results.length,
        refusals: refusals.length,
      }),
    );
  } finally {
    releaseHead.resolve();
    releaseTail.resolve();
  }
});
