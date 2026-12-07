// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { ContentSession } from "@otk/protocol";
import { DatabaseSync } from "node:sqlite";
import { serve } from "./http.ts";
import type { OpencodeV2Test } from "./opencode-v2.ts";
import type { OpencodeTest } from "./opencode.ts";
import { SidecarTest } from "./sidecar.ts";
import { WsClient } from "./ws-client.ts";

/** Hold the real native subscription while admission and retained reads run. */
export async function createDuringHeldResync(
  native: OpencodeV2Test | OpencodeTest,
): Promise<ContentSession> {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const v2 = "serviceFile" in native;
  const eventPath = v2 ? "/api/event" : "/global/event";
  const createPath = v2 ? "/api/session" : "/session";
  let creates = 0;
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      if (url.pathname === eventPath) {
        entered.resolve();
        await release.promise;
      }
      if (url.pathname === createPath && request.method === "POST") creates++;
      return await fetch(
        new Request(new URL(url.pathname + url.search, native.url), request),
      );
    },
  );
  const url = `http://127.0.0.1:${proxy.addr.port}`;
  if (v2) {
    const service = JSON.parse(await Deno.readTextFile(native.serviceFile));
    await Deno.writeTextFile(
      native.serviceFile,
      JSON.stringify({ ...service, url }),
    );
  }
  try {
    const app = v2
      ? await SidecarTest.start(native)
      : await SidecarTest.start(native, { harness: { url } });
    const client = new WsClient(app.url);
    await client.connect(native.directory);
    await entered.promise;
    const welcome = await client.wait((frame) => frame.t === "welcome");
    assert(welcome.t === "welcome");
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: welcome.requests.window.id,
    };
    const params = { directory: native.directory, title: "RPC creation" };
    client.send({ t: "request", ref, method: "session.create", params });
    const pending = await client.wait((frame) =>
      (frame.t === "request.progress" && frame.progress.phase === "waiting" ||
        frame.t === "request.result" || frame.t === "request.rejected") &&
      frame.ref.key === ref.key
    );
    assert(pending.t === "request.progress", "Cold create must stay pending");
    await client.rpc("inbox.get", {});
    assertEquals(creates, 0);
    const db = new DatabaseSync(`${app.statePath}/otk.db`, { readOnly: true });
    try {
      const receipt = db.prepare(
        "SELECT dispatched_at FROM request_receipts WHERE client_id=? AND intent_key=?",
      ).get(ref.clientID, ref.key);
      assertEquals(receipt?.dispatched_at, null);
    } finally {
      db.close();
    }
    assert(
      !client.frames.some((frame) =>
        frame.t === "request.result" && frame.ref.key === ref.key
      ),
    );
    release.resolve();
    const result = await client.wait((frame) =>
      frame.t === "request.result" && frame.ref.key === ref.key
    );
    assert(
      result.t === "request.result" && result.outcome.ok,
      JSON.stringify(result),
    );
    assertEquals(creates, 1);
    await client.close();
    return result.outcome.result as ContentSession;
  } finally {
    release.resolve();
  }
}
