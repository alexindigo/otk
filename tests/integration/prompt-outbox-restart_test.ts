// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  ascendingID,
  type OutboxPrompt,
  type OutboxStatus,
} from "@otk/protocol";
import { FakeLlm } from "../support/fake-llm.ts";
import { serve } from "../support/http.ts";
import { nativeKind } from "../support/native.ts";
import { OpencodeTest, waitFor } from "../support/opencode.ts";
import { withResources } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

async function checkInterruptedForwarding(accepted: boolean) {
  const fake = new FakeLlm();
  const native = await OpencodeTest.start(fake);
  const target = await native.createSession("Lost V1 prompt receipt");
  const id = ascendingID("msg");
  const text = "Reconcile the actual native prompt by exact ID.";
  const posts: unknown[] = [];
  const release = Promise.withResolvers<void>();
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const forward = () =>
        fetch(new Request(native.url + url.pathname + url.search, request));
      if (
        request.method !== "POST" ||
        url.pathname !== `/session/${target.nativeID}/prompt_async`
      ) return await forward();
      const { messageID } = await request.clone().json();
      posts.push(messageID);
      if (posts.length !== 1) return await forward();
      // Park the response after V1 takes the POST, or park the POST itself
      // before native can take it. A killed OTK process cannot tell which.
      const response = accepted ? await forward() : new Response(null, {
        status: 503,
      });
      await release.promise;
      return response;
    },
  );
  const app = await SidecarTest.start(native, {
    harness: { url: `http://127.0.0.1:${proxy.addr.port}` },
  });
  const promptID = { sessionID: target.id, messageID: id };
  const status = (client: WsClient) =>
    client.rpc<OutboxStatus | null>("session.outbox.status", promptID);
  const nativeIDs = async () =>
    (await native.request<{ info: { id: string; role: string } }[]>(
      `/session/${target.id}/message`,
    )).filter(({ info }) => info.role === "user").map(({ info }) => info.id);
  try {
    const first = new WsClient(app.url);
    await first.connect(native.directory, target.id);
    fake.queue({ forPrompt: text, chunks: ["Native work completed."] });
    const input: OutboxPrompt = {
      ...promptID,
      mode: "normal",
      parts: [{ kind: "text", text }],
      model: { provider: "fake", model: "scripted" },
    };
    assertEquals(
      await first.rpc("session.outbox.enqueue", input),
      { messageID: id, state: "queued" },
    );
    await waitFor(() => posts.length, (count) => count === 1);
    assertEquals((await status(first))?.state, {
      phase: "handed",
      evidence: "in-flight",
    });
    if (accepted) await waitFor(nativeIDs, (ids) => ids.includes(id));
    else assertEquals(await nativeIDs(), []);
    assert(app.process.kill("SIGKILL"));
    await app.restart(() => {
      release.resolve();
      return Promise.resolve();
    });
    const recovered = new WsClient(app.url);
    await recovered.connect(native.directory, target.id);
    const settled = await waitFor(
      () => status(recovered),
      (value) =>
        accepted
          ? value?.state.phase === "accepted" ||
            value?.state.phase === "started"
          : value?.state.phase === "unknown" &&
            value.state.evidence === "not-in-history" &&
            value.item?.resendable === true,
    );
    assertEquals(posts, [id]);
    if (accepted) assertEquals(await nativeIDs(), [id]);
    else {
      assertEquals(await nativeIDs(), []);
      assertEquals(settled?.item?.parts, [{ kind: "text", text }]);
      // Decision 3: Send again is a new intent linked to the unconfirmed one,
      // never a second native submit of the same identity.
      const again = await recovered.rpc<
        { queued: boolean; messageID?: string }
      >(
        "session.outbox.retry",
        promptID,
      );
      assertEquals(again.queued, true);
      assert(again.messageID && again.messageID !== id);
      const linked = { sessionID: target.id, messageID: again.messageID };
      await waitFor(
        () =>
          recovered.rpc<OutboxStatus | null>("session.outbox.status", linked),
        (value) =>
          value?.state.phase === "accepted" || value?.state.phase === "started",
      );
      assertEquals(posts, [id, again.messageID]);
      assertEquals(await nativeIDs(), [again.messageID]);
      assertEquals(await recovered.rpc("session.outbox.retry", promptID), {
        queued: false,
      });
    }
  } finally {
    release.resolve();
  }
}

for (const accepted of [true, false]) {
  const history = accepted ? "recorded" : "missing";
  Deno.test({
    name: `V1 outbox restart does not replay a ${history} prompt`,
    ignore: nativeKind !== "opencode-v1",
    fn: () =>
      withResources(
        "V1 outbox restart",
        () => checkInterruptedForwarding(accepted),
      ),
  });
}
