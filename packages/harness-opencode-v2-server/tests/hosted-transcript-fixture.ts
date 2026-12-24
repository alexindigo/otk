// SPDX-License-Identifier: LGPL-3.0-only
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import {
  bounded,
  resources,
  tempDir,
} from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { registration } from "../registration.ts";
import type { V2Event } from "../stream.ts";

type HostedSink = NonNullable<
  Parameters<ReturnType<typeof hostedFixture>["core"]["start"]>[0]
>;

export async function hostedTranscript(
  read: (path: string, query: URLSearchParams) => Response | undefined,
  sink: Partial<Pick<HostedSink, "content" | "invalidate">>,
  messages = cfg().messages,
  publication = testPublication(messages),
  locations: readonly { directory: string }[] = [],
) {
  const connected = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  function frame(event: V2Event) {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function respond(request) {
      const { pathname: path, searchParams } = new URL(request.url);
      switch (path) {
        case "/api/info":
          return Response.json({ version: "2.2.6", pid: 42 });
        case "/api/debug/location":
          return Response.json(locations);
        case "/api/session/active":
          return Response.json({ data: {} });
        case "/api/shell":
          return Response.json({ data: [] });
        case "/api/event":
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
                frame({ type: "server.connected", data: {} });
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        default:
          return read(path, searchParams) ??
            new Response(null, { status: 404 });
      }
    },
  );
  resources().defer("native transcript server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-hosted-transcript-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const host = hostedFixture(
    registration,
    { serviceFile, harness: cfg().harness, messages },
    {},
    publication,
  );
  resources().defer("hosted transcript adapter", () => host.core.stop());
  await host.core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content() {},
    ...sink,
  });
  await bounded("native transcript stream connected", connected.promise);
  return { host, frame };
}
