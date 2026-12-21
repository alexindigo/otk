// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  ascendingID,
  type MessagePage,
  type PromptReceipt,
} from "@otk/protocol";
import { FreezeProxy } from "../support/freeze-proxy.ts";
import { serve } from "../support/http.ts";
import { nativeBehavior, nativeDiscovery } from "../support/native-testing.ts";
import { resources, test } from "../support/resources.ts";
import { waitFor } from "../support/opencode.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

test("native reconnect settles the original held session metadata read on the same socket", async () => {
  const { oc } = await nativeBehavior();
  const session = await oc.createSession("Parked metadata read");
  const release = Promise.withResolvers<void>();
  const path = `/session/${session.id.replace(/^opcv[12]-/, "")}`;
  let hold = false;
  const http = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      if (hold && request.method === "GET" && url.pathname.endsWith(path)) {
        hold = false;
        await release.promise;
      }
      if (request.signal.aborted) return new Response(null, { status: 503 });
      return fetch(
        new Request(new URL(url.pathname + url.search, oc.url), request),
      );
    },
  );
  const proxy = new FreezeProxy(http.addr.port);
  const url = `http://127.0.0.1:${proxy.port}`;
  resources().defer("reconnect proxy", () => proxy.stop());
  const server = await SidecarTest.start({
    root: oc.root,
    directory: oc.directory,
    db: oc.db,
    kind: oc.kind,
    url,
    discoveryEnv: await nativeDiscovery(oc, url),
  }, { requests: { livenessms: 120000 } });
  const client = new WsClient(server.url);
  resources().defer("parked read socket", () => client.close());
  await client.connect();
  await client.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  const welcome = client.frames.find((frame) => frame.t === "welcome");
  assert(welcome?.t === "welcome");
  const ref = {
    clientID: crypto.randomUUID(),
    id: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: welcome.requests.window.id,
  };
  hold = true;
  try {
    client.send({
      t: "request",
      ref,
      method: "session.get",
      params: { sessionID: session.id, purpose: "send" },
    });
    await waitFor(() => !hold, Boolean);
    proxy.retarget(undefined);
    await client.wait((frame) =>
      frame.t === "harness" && frame.state === "reconnecting"
    );
    await client.wait((frame) =>
      frame.t === "request.progress" && frame.ref.key === ref.key &&
      frame.progress.code === "backend-unavailable"
    );
  } finally {
    release.resolve();
    proxy.retarget(http.addr.port);
  }
  const outage = client.frames.findIndex((frame) =>
    frame.t === "harness" && frame.state === "reconnecting"
  );
  await waitFor(
    () =>
      client.frames.slice(outage + 1).some((frame) =>
        frame.t === "harness" && frame.state === "connected"
      ),
    Boolean,
  );
  const result = await client.wait(
    (frame) => frame.t === "request.result" && frame.ref.key === ref.key,
    8000,
  );
  assert(result.t === "request.result" && result.outcome.ok);
  assertEquals((result.outcome.result as { id: string }).id, session.id);
  assertEquals(
    client.frames.filter((frame) => frame.t === "welcome").length,
    1,
  );
});

test("native reconnect resolves a prompt whose accepted response was lost without another POST", async () => {
  const { oc, fake } = await nativeBehavior();
  const session = await oc.createSession("Lost prompt receipt");
  const messageID = ascendingID("msg");
  const accepted = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  let posts = 0;
  const http = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const isPrompt = request.method === "POST" &&
        /\/session\/[^/]+\/(?:prompt|prompt_async)$/.test(url.pathname);
      if (isPrompt) posts++;
      const response = await fetch(
        new Request(new URL(url.pathname + url.search, oc.url), request),
      );
      if (isPrompt) {
        accepted.resolve(response.status);
        await release.promise;
      }
      return response;
    },
  );
  const proxy = new FreezeProxy(http.addr.port);
  const url = `http://127.0.0.1:${proxy.port}`;
  const server = await SidecarTest.start({
    root: oc.root,
    directory: oc.directory,
    db: oc.db,
    kind: oc.kind,
    url,
    discoveryEnv: await nativeDiscovery(oc, url),
  });
  const client = new WsClient(server.url);
  resources().defer("parked effect socket", () => client.close());
  try {
    await client.connect(oc.directory, session.id);
    await client.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    const welcome = client.frames.find((frame) => frame.t === "welcome");
    assert(welcome?.t === "welcome");
    const ref = {
      clientID: crypto.randomUUID(),
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: welcome.requests.window.id,
    };
    client.send({
      t: "request",
      ref,
      method: "session.prompt",
      params: {
        sessionID: session.id,
        mode: "normal",
        messageID,
        model: { provider: "fake", model: "scripted" },
        parts: [{ kind: "text", text: "Once across reconnect" }],
      },
    });
    const status = await accepted.promise;
    assert(status >= 200 && status < 300);
    // The fake provider has seen the real prompt, so history proof has landed.
    await waitFor(() => fake.requests.length, (count) => count > 0);
    proxy.freeze();
    proxy.disconnect();
    await client.wait((frame) =>
      frame.t === "harness" && frame.state === "reconnecting"
    );
    release.resolve();
    proxy.thaw();
    const result = await client.wait((frame) =>
      frame.t === "request.result" && frame.ref.key === ref.key
    );
    assert(
      result.t === "request.result" && result.outcome.ok,
      JSON.stringify(result),
    );
    assertEquals((result.outcome.result as PromptReceipt).messageID, messageID);
    const page = await client.rpc<MessagePage>("session.messages", {
      sessionID: session.id,
    });
    assertEquals(
      page.items.filter((row) => row.role === "user").map((row) => row.id),
      [messageID],
    );
    assertEquals(posts, 1);
    assertEquals(
      client.frames.filter((frame) => frame.t === "welcome").length,
      1,
    );
  } finally {
    release.resolve();
    proxy.thaw();
  }
});
