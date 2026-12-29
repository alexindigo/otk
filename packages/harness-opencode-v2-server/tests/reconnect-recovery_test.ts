// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  Admission,
  ReaderReadInput,
  ReportPort,
  StreamID,
} from "@otk/contract";
import { OpencodeV2ServerAdapter } from "../adapter.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";

async function waitUntil(
  check: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("V2 reconnect recovers cleanly when a native restart interrupts wedged catalog and inventory reads", async () => {
  const root = await tempDir("v2-reconnect-recovery-");
  const directory = "/repo";
  const serviceFile = `${root}/service.json`;
  const settings = cfg();

  let serverPid = 1001;
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sseGeneration = 0;

  const startNativeServer = (pid: number) =>
    Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => {
        const url = new URL(request.url);
        const path = url.pathname;
        if (path === "/api/info") {
          return Response.json({ version: "2.2.6", pid });
        }
        if (path === "/api/session/active") return Response.json({ data: {} });
        if (path === "/api/debug/location") {
          return Response.json([{ directory }]);
        }
        if (path === "/api/shell") {
          return Response.json({ location: { directory }, data: [] });
        }
        if (path === "/api/permission/request" || path === "/api/form") {
          return Response.json({ location: { directory }, data: [] });
        }
        if (path === "/api/location") {
          return Response.json({
            directory,
            project: { id: "proj-1", canonical: directory },
          });
        }
        if (path === "/api/project") {
          return Response.json([
            { id: "proj-1", canonical: directory, name: "Repo" },
          ]);
        }
        if (path === "/api/worktree") {
          return Response.json([]);
        }
        if (path === "/api/event") {
          sseGeneration++;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                sseController = controller;
                controller.enqueue(
                  new TextEncoder().encode(
                    'data: {"type":"server.connected","data":{}}\n\n',
                  ),
                );
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(null, { status: 404 });
      },
    );

  let server = startNativeServer(serverPid);
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: serverPid,
    }),
  );

  // Simulate an admission / reader owner that becomes unresponsive to abort
  // during generation 1 (matching a wedged DigestBridge.#start), then recovers
  // once generation 2 starts.
  let stallAdmission = false;
  let stallReader = false;
  const catalogStalled = Promise.withResolvers<void>();
  const inventoryStalled = Promise.withResolvers<void>();
  const lateLease = Promise.withResolvers<() => void>();
  const lateReader = Promise.withResolvers<{ served: boolean }>();
  let lateReleased = 0;

  const admission: Admission = {
    acquire(input, { signal }) {
      signal.throwIfAborted();
      if (stallAdmission && input.lane === "foreground") {
        catalogStalled.resolve();
        // Deliberately ignore signal to prove NativeReadiness fences it.
        return lateLease.promise.then((release) => ({ release }));
      }
      return Promise.resolve({ release() {} });
    },
  };

  const reader = (
    input: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<{ served: boolean; value?: unknown }> => {
    signal.throwIfAborted();
    if (stallReader && input.member === "projects.seeds") {
      inventoryStalled.resolve();
      // Deliberately ignore signal to prove adapter reader fence unwinds it.
      return lateReader.promise;
    }
    return Promise.resolve({ served: false });
  };

  const statuses: string[] = [];
  let streamSeq = 0;
  const report: ReportPort = {
    open() {
      return { stream: `stream-${++streamSeq}` as StreamID };
    },
    close() {},
    status(value) {
      if (value.state) statuses.push(value.state);
    },
    sessions() {},
    transcript() {},
    requests() {},
    projects() {},
  };

  const adapter = new OpencodeV2ServerAdapter(
    {
      serviceFile,
      harness: { ...settings.harness, requestms: 2000, reconnectmax: 1 },
      messages: settings.messages,
      digest: settings.digest,
      catalogs: settings.catalogs,
      report,
      admission,
      reader,
    },
    undefined,
    () => {},
  );

  try {
    await adapter.start(
      {
        environment: {
          id: "host",
          epoch: 1,
          facets: {},
        },
        settings: {},
      },
      { signal: new AbortController().signal },
    );
    assertEquals(statuses.at(-1), "connected");

    // Start both a catalog.project read and an inventory refresh while
    // admission/reader are wedged.
    stallAdmission = true;
    stallReader = true;

    const projectRead = adapter.catalogs!.catalogs.get(directory, "project");
    void projectRead.catch(() => {});
    sseController!.enqueue(
      new TextEncoder().encode(
        'data: {"type":"worktree.updated","data":{}}\n\n',
      ),
    );
    await Promise.all([catalogStalled.promise, inventoryStalled.promise]);

    // Restart the native server: drop the SSE body like a real process restart,
    // remove service.json briefly, then bring up a new healthy server.
    const oldServer = server;
    sseController!.error(new TypeError("error reading a body from connection"));
    await oldServer.shutdown();
    await Deno.remove(serviceFile);

    stallAdmission = false;
    stallReader = false;
    serverPid = 1002;
    server = startNativeServer(serverPid);
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid: serverPid,
      }),
    );

    // Must transition through reconnecting and recover to connected promptly.
    await waitUntil(
      () => statuses.filter((s) => s === "connected").length >= 2,
      4000,
      "generation 2 connected status",
    );
    assert(statuses.includes("reconnecting"));
    assertEquals(statuses.at(-1), "connected");
    assert(sseGeneration >= 2);

    // A late grant from the wedged generation-1 admission must still be released.
    lateLease.resolve(() => {
      lateReleased++;
    });
    await waitUntil(() => lateReleased === 1, 1000, "late lease release");

    // CatalogExecutor's sole "catalog" lane must NOT be leaked: a new
    // catalog.project read must settle cleanly on generation 2.
    const projects = await adapter.catalogs!.catalogs.get(directory, "project");
    assertEquals(projects.length, 1);
    assertEquals(projects[0].id, "proj-1");
  } finally {
    lateLease.resolve(() => {});
    lateReader.resolve({ served: false });
    await adapter.stop({}, { signal: new AbortController().signal });
    await server.shutdown();
  }
});
