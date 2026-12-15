// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 6, rule 3 (2.277): the ledger admits a held Send by its own
// identity across transport windows and restarts. The browser's pump hands
// the same request over again; it reaches native exactly once, and
// different input under that identity never dispatches.
import { assertEquals, assertRejects } from "@std/assert";
import { ascendingID, type OutboxPrompt } from "@otk/protocol";
import { nativeFixture } from "../support/native-fixture.ts";
import { waitFor } from "../support/opencode.ts";
import { test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

type Barrier = "acknowledgement" | "restart";

for (const barrier of ["acknowledgement", "restart"] as const) {
  test(`@messages a held Send replayed after a lost ${barrier} reaches native once`, async () => {
    await replayByIdentity(barrier);
  });
}

async function replayByIdentity(barrier: Barrier) {
  const f = await nativeFixture();
  const clients: WsClient[] = [];
  try {
    const target = await f.oc.session<{ id: string }>("/session", {
      method: "POST",
      body: { title: `Replay after ${barrier}` },
    });
    const server = await f.sidecar();
    const text = `Deliver this once despite the lost ${barrier}.`;
    const input: OutboxPrompt = {
      sessionID: target.id,
      messageID: ascendingID("msg"),
      mode: "normal",
      parts: [{ kind: "text", text }],
    };
    const rows = () =>
      f.oc.request<
        {
          info: { id: string; role: string; time?: { completed?: number } };
        }[]
      >(`/session/${target.id}/message`);
    const userIDs = async () =>
      (await rows()).filter(({ info }) => info.role === "user").map((
        { info },
      ) => info.id);
    f.fake.queue({ chunks: ["Delivered exactly once."] });
    const connect = async () => {
      const client = new WsClient(server.url);
      clients.push(client);
      await client.connect();
      return client;
    };
    // The first window admits it; its reply is the part that is lost.
    const first = await connect();
    await first.rpc("session.outbox.enqueue", input);
    await waitFor(userIDs, (ids) => ids.includes(input.messageID));
    if (barrier === "restart") await server.restart();
    // A new page (or a reconnected one) hands the same request over again
    // in a new transport window.
    const again = await connect();
    const replayed = await again.rpc<{ messageID: string }>(
      "session.outbox.enqueue",
      input,
    );
    assertEquals(replayed.messageID, input.messageID);
    await waitFor(
      rows,
      (list) =>
        list.some(({ info }) =>
          info.role === "assistant" && !!info.time?.completed
        ),
    );
    assertEquals(await userIDs(), [input.messageID]);
    // Different input under the same identity is refused, never dispatched.
    await assertRejects(() =>
      again.rpc("session.outbox.enqueue", {
        ...input,
        parts: [{ kind: "text", text: "Something else" }],
      })
    );
    assertEquals(await userIDs(), [input.messageID]);
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    await f.stop();
  }
}
