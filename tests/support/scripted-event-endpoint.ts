// SPDX-License-Identifier: LGPL-3.0-only
import { resources } from "./resources.ts";

/** Own a loopback SSE peer; the caller supplies its native routes and frames. */
export function scriptedEventEndpoint(
  eventPath: string,
  firstFrame: object,
  respond: (request: Request) => Response | undefined,
) {
  const encoder = new TextEncoder();
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  function frame(event: object) {
    if (!stream) throw new Error("No scripted event connection");
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function handle(request) {
      if (new URL(request.url).pathname !== eventPath) {
        return respond(request) ?? new Response(null, { status: 404 });
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            frame(firstFrame);
          },
          cancel() {
            stream = undefined;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  resources().defer("scripted event endpoint", () => server.shutdown());
  return { url: `http://127.0.0.1:${server.addr.port}`, frame };
}
