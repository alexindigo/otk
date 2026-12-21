// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { IndexEntry, RpcResult } from "@otk/protocol";
import { BrowserV2Native } from "../support/browser-native.ts";
import { serve } from "../support/http.ts";
import { nativeVersion } from "../support/native.ts";
import { nativeFixture } from "../support/native-fixture.ts";
import { waitFor } from "../support/opencode.ts";
import { withResources } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

function shellEvidence(entry?: IndexEntry, shellID?: string) {
  const work = entry?.activity?.work;
  return {
    authority: entry?.activityAuthority ?? null,
    fresh: work?.fresh === true,
    complete: work?.shellsComplete === true,
    deleted: !!entry?.deleted,
    keys: work?.keys.length ?? 0,
    hasShell: shellID !== undefined && work?.keys.includes(shellID) === true,
    hasTerminal: shellID !== undefined &&
      work?.terminalShells?.includes(shellID) === true,
  };
}

const name = "native shell stop with event and inventory publication parked";
Deno.test({
  name,
  ignore: nativeVersion !== "2.2.6",
  fn: () => withResources(name, probeShellStop),
});

async function probeShellStop(): Promise<void> {
  const f = await nativeFixture();
  const { oc } = f;
  assert(oc instanceof BrowserV2Native);
  const { native } = oc;
  const location = { directory: oc.directory };
  const command = "exec sleep 90";
  const release = Promise.withResolvers<void>();
  let holding = false, shellPath: string | undefined;
  let streamCount = 0, forwardedBytes = 0, parkedBytes = 0;
  let parkedInventories = 0, deletes = 0;
  function unfreeze() {
    holding = false;
    release.resolve();
  }
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async function forward(request) {
      const url = new URL(request.url);
      if (request.method === "DELETE" && url.pathname === shellPath) deletes++;
      const response = await fetch(
        new Request(oc.url + url.pathname + url.search, request),
      );
      // The V2 resync can fill the roster without SSE. Fence its response,
      // including a GET whose request started before the cut.
      if (
        request.method === "GET" && url.pathname === "/api/shell" && holding
      ) {
        parkedInventories++;
        await release.promise;
      }
      if (
        !response.body ||
        !response.headers.get("content-type")?.includes("text/event-stream")
      ) {
        return response;
      }
      streamCount++;
      const headers = new Headers(response.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      const events = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform: async function forwardEvents(chunk, stream) {
            if (holding) {
              parkedBytes += chunk.byteLength;
              await release.promise;
            }
            stream.enqueue(chunk);
            forwardedBytes += chunk.byteLength;
          },
        }),
      );
      return new Response(events, { status: response.status, headers });
    },
  );
  const app = await f.sidecar({
    harness: { url: `http://127.0.0.1:${proxy.addr.port}` },
    requests: { maxpending: 1 },
  });
  const actor = new WsClient(app.url);
  await actor.connect();
  await actor.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  await waitFor(() => app.log.includes('"phase":"history-complete"'), Boolean);

  // This ID did not exist during bootstrap. A crumb leases metadata without
  // subscribing to the body or selecting the session for another native read.
  const target = await oc.createSession("Stale shell index witness");
  actor.lease({ crumbs: [target.id], rows: [] });
  await actor.wait((frame) => frame.t === "view.ready" && frame.epoch === 1);
  function evidence(shellID?: string) {
    return shellEvidence(actor.entry(target.id), shellID);
  }
  const before = await waitFor(
    evidence,
    (row) =>
      row.authority === "current" && row.fresh && row.complete &&
      !row.deleted &&
      row.keys === 0,
  );
  const streamsAtCut = streamCount, bytesAtCut = forwardedBytes;
  assert(streamsAtCut > 0 && bytesAtCut > 0);

  async function runningShell() {
    return (await native.nativeApi.shell.list({ location })).data.find((row) =>
      row.metadata.sessionID === target.nativeID && row.command === command &&
      row.status === "running"
    );
  }
  let owned: Awaited<ReturnType<typeof runningShell>>;
  let shell: ReturnType<typeof native.nativeApi.session.shell> | undefined;
  let indexedWhileHeld: ReturnType<typeof evidence> | undefined;
  let exactRunningBeforeStop: boolean | undefined;
  let exactRunningAfterStop: boolean | undefined;
  let publishedAfterRelease: boolean | undefined;
  let bytesAtStop: number | undefined;
  let result: RpcResult<"shell.terminate"> | undefined;
  try {
    holding = true;
    shell = native.nativeApi.session.shell({
      sessionID: target.nativeID,
      command,
    });
    void shell.catch(() => {});
    owned = await waitFor(runningShell, Boolean);
    assert(owned);
    const shellID = owned.id;
    shellPath = `/api/shell/${shellID}`;
    await waitFor(() => parkedBytes, (bytes) => bytes > 0);
    assertEquals(streamCount, streamsAtCut);
    assertEquals(forwardedBytes, bytesAtCut);
    exactRunningBeforeStop = (await runningShell())?.id === shellID;
    indexedWhileHeld = evidence(shellID);
    assert(exactRunningBeforeStop);
    assertEquals(indexedWhileHeld, before);

    result = await actor.rpc<RpcResult<"shell.terminate">>("shell.terminate", {
      sessionID: target.id,
      shellID,
    });
    bytesAtStop = forwardedBytes;
    assertEquals(streamCount, streamsAtCut);
    assertEquals(bytesAtStop, bytesAtCut);
    if (result.state === "already-ended") {
      assertEquals(deletes, 0);
      assertEquals(evidence(shellID), before);
      exactRunningAfterStop = (await runningShell())?.id === shellID;
      assert(exactRunningAfterStop);
      unfreeze();
      publishedAfterRelease = await waitFor(
        () => evidence(shellID).hasShell,
        Boolean,
      );
    }
    assertEquals(result, { state: "stopped" });
    assertEquals(deletes, 1);
  } catch (error) {
    console.error(
      "shell-stop-stale-index",
      JSON.stringify({
        before,
        indexedWhileHeld,
        exactRunningBeforeStop,
        exactRunningAfterStop,
        publishedAfterRelease,
        result: result?.state,
        bytesAtCut,
        bytesAtStop,
        parkedBytes,
        parkedInventories,
        streamsAtCut,
        streamCount,
        deletes,
      }),
    );
    throw error;
  } finally {
    unfreeze();
    await oc.interrupt(target.id).catch(() => {});
    // Session interrupt alone does not stop this independent shell on 2.2.6.
    // Cleanup goes directly to native and is not counted by the proxy.
    owned ??= await runningShell().catch(() => undefined);
    if (owned) {
      await native.nativeApi.shell.remove({ location, id: owned.id }).catch(
        () => {},
      );
    }
    await shell?.catch(() => {});
    await actor.close();
    await f.stop();
  }
}
