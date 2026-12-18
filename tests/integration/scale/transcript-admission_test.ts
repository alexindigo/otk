// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { FETCH_SLOTS, type RequestRef, type ServerFrame } from "@otk/protocol";
import { isTranscriptRead } from "../../../core/requests/admission.ts";
import { start } from "../../../main.ts";
import { cfg } from "../../support/config.ts";
import { FakeLlm } from "../../support/fake-llm.ts";
import { waitFor } from "../../support/opencode.ts";
import { resources, tempDir, test } from "../../support/resources.ts";
import { createScale, scaleDiscovery } from "../../support/scale-native.ts";
import { V2SessionScale } from "../../support/v2-session-scale.ts";
import { WsClient } from "../../support/ws-client.ts";

test("legacy wire burst admits a selected transcript ahead of 2,599 explicit bodies without refusal", async () => {
  const root = await tempDir("ta-"), fake = new FakeLlm();
  const native = await createScale(join(root, "fixture"), root, fake);
  await scaleDiscovery(native);
  const config = cfg();
  config.server.port = 0;
  config.auth.type = "none";
  config.state.path = join(root, "otk");
  config.harness.url = native.url;
  config.harness.db = native.db;
  config.requests.maxpending = 1;
  if (native instanceof V2SessionScale) {
    config.harness.type = "opencode-v2-server";
  }
  const app = await start(config);
  resources().defer("transcript admission scale application", () => app.stop());
  const base = `http://127.0.0.1:${app.server.addr.port}`;
  const peer = new WsClient(base);
  const sessions = native.manifest.sessions.slice(-2600);
  assertEquals(sessions.length, 2600);
  const selected = sessions[0];
  const registry = app.requests.options.registry;
  assertEquals(registry.methods().filter(isTranscriptRead).sort(), [
    "history.messages",
    "session.messages",
  ]);
  assert(!registry.methods().includes("session.transcriptDelta"));
  assert(registry.methods().includes("storage.reconcile"));
  for (
    const [method, params] of [
      ["session.messages", { sessionID: selected.id }],
      ["session.messages", { sessionID: selected.id, readOutcome: true }],
      ["session.messages", { sessionID: selected.id, before: "cursor" }],
      ["history.messages", { sessionID: selected.id }],
      ["history.messages", { sessionID: selected.id, before: "cursor" }],
      ["history.messages", {
        sessionID: selected.id,
        scope: { messageIDs: ["msg-a"], bodyOnly: true },
      }],
    ] as const
  ) assert(registry.prepare(method, params));
  const inFlight = { current: 0, legacy: 0 };
  const peak = { ...inFlight };
  const listMessages = app.backend.core.listMessages.bind(app.backend.core);
  app.backend.core.listMessages = async (id, opts, signal) => {
    const lane = opts.foreground ? "current" : "legacy";
    assertEquals(lane, id === selected.id ? "current" : "legacy");
    peak[lane] = Math.max(peak[lane], ++inFlight[lane]);
    try {
      return await listMessages(id, opts, signal);
    } finally {
      inFlight[lane]--;
    }
  };
  await peer.connect(selected.directory, selected.id);
  await peer.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  const welcome = peer.frames.find((frame) => frame.t === "welcome");
  assert(welcome);
  const clientID = crypto.randomUUID();
  const admitted: string[] = [], settled: string[] = [];
  const rejected: string[] = [];
  const refs = new Map<string, string>();
  peer.ws.on("message", (raw) => {
    const frame: ServerFrame = JSON.parse(raw.toString());
    if (frame.t === "request.accepted" && !frame.replayed) {
      const id = refs.get(frame.ref.key);
      if (id) admitted.push(id);
    } else if (frame.t === "request.result") {
      const id = refs.get(frame.ref.key);
      if (!id) return;
      if (frame.outcome.ok) settled.push(id);
      else rejected.push(frame.outcome.error.code);
      peer.send({
        t: "request.received",
        refs: [{ ref: frame.ref, seq: frame.seq }],
      });
    } else if (frame.t === "request.rejected") rejected.push(frame.error.code);
  });
  for (const { id } of sessions) {
    const ref: RequestRef = {
      clientID,
      key: crypto.randomUUID(),
      id: crypto.randomUUID(),
      window: welcome.requests.window.id,
    };
    refs.set(ref.key, id);
    peer.send({
      t: "request",
      ref,
      method: "session.messages",
      params: { sessionID: id },
    });
  }
  try {
    const health = async () => {
      const response = await fetch(`${base}/api/health`);
      assert(response.ok);
      await response.body?.cancel();
    };
    await health();
    await waitFor(() => admitted[0] ?? rejected[0], Boolean);
    assertEquals(admitted[0], selected.id);
    await waitFor(() => admitted.length, (count) => count >= 2);
    // Sample an answer with real queue depth, not a latency target.
    assert(settled.length < sessions.length);
    await health();
    await waitFor(
      () => settled.length + rejected.length,
      (count) => count >= sessions.length,
      600000,
    );
    assertEquals(rejected, []);
    const demanded = sessions.map(({ id }) => id).sort();
    assertEquals(refs.size, 2600);
    assertEquals(admitted.sort(), demanded);
    assertEquals(settled.sort(), demanded);
    assertEquals(peak, { current: FETCH_SLOTS.current, legacy: 1 });
    await health();
  } finally {
    await peer.close();
  }
});
