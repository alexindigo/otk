// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { MessagePage, ServerFrame } from "@otk/protocol";
import { InboxReceiver } from "@otk/client";
import { nativeBehavior } from "../support/native-testing.ts";
import { waitFor } from "../support/opencode.ts";
import { test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

test("a stock native transcript completes while an Inbox credit is withheld", async () => {
  const { fake, oc, sidecar } = await nativeBehavior();
  const { id } = await oc.createSession("Inbox pacing witness");
  const answer = "Credited bulk must not block the selected transcript.";
  fake.queue({ chunks: [answer] });
  await oc.prompt(id, "Provide the fixture answer");
  await waitFor(
    () => oc.readMessages(id),
    (rows) => JSON.stringify(rows).includes(answer),
  );
  const server = await sidecar();
  const peer = new WsClient(server.url);
  await peer.connect(oc.directory, id, true);
  const first = await peer.wait((frame) => frame.t === "inbox.fragment");
  assert(first.t === "inbox.fragment");
  await peer.wait((frame) => frame.t === "view.ready");
  await peer.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );

  // Install a new lease cut while the first packet still owns the credit.
  peer.lease({ directory: oc.directory, selected: id, crumbs: [id], rows: [] });
  await peer.wait((frame) => frame.t === "view.ready" && frame.epoch === 2);
  const page = await peer.rpc<MessagePage>("session.messages", {
    sessionID: id,
  });
  assert(JSON.stringify(page.items).includes(answer));
  assertEquals(peer.frames.filter((frame) => frame.t === "inbox.fragment"), [
    first,
  ]);

  const replica = new InboxReceiver();
  replica.receive(await peer.wait((frame) => frame.t === "welcome"));
  const baselines: ServerFrame[] = [];
  for (let credit = 1; baselines.length < 2; credit++) {
    const packet = await peer.wait((frame) =>
      frame.t === "inbox.fragment" && frame.inboxCredit === credit
    );
    const delivery = replica.receive(packet);
    assertEquals(delivery.credit, credit);
    if (delivery.frame?.t === "inbox.snapshot") baselines.push(delivery.frame);
    peer.send({ t: "inbox.applied", credit });
  }
  assertEquals(baselines.map((frame) => frame.epoch), [1, 2]);
});
