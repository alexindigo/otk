// SPDX-License-Identifier: LGPL-3.0-only

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; name: string; input: unknown; id?: string };

export type ModelRequest = {
  model: string;
  stream?: boolean;
  system?: unknown;
  tools?: { name: string }[];
  output_config?: { effort?: string };
  messages: { role: string; content: string | Record<string, unknown>[] }[];
};

/** What the scripted model says next. `hold` pauses before the last block. */
export type Reply = { blocks: Block[]; hold?: Promise<unknown> };

/** Everything sent since the model last spoke. Claude Code can put its own
 * reminders in separate messages after the prompt. */
function newParts(request: ModelRequest): Record<string, unknown>[] {
  const from = request.messages.findLastIndex(({ role }) =>
    role === "assistant"
  );
  return request.messages.slice(from + 1).flatMap(({ content }) =>
    typeof content === "string" ? [{ type: "text", text: content }] : content
  );
}

export function lastText(request: ModelRequest): string {
  return newParts(request).filter(({ type }) => type === "text")
    .map(({ text }) => String(text)).join("\n");
}

export function lastToolResult(request: ModelRequest) {
  return newParts(request).findLast(({ type }) => type === "tool_result");
}

const usage = {
  input_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 5,
};

function wire(block: Block, index: number, id: string) {
  if (block.type === "text") {
    const half = Math.ceil(block.text.length / 2);
    return {
      start: { type: "text", text: "" },
      deltas: [block.text.slice(0, half), block.text.slice(half)]
        .filter(Boolean).map((text) => ({ type: "text_delta", text })),
      full: block,
    };
  }
  if (block.type === "thinking") {
    return {
      start: { type: "thinking", thinking: "", signature: "" },
      deltas: [
        { type: "thinking_delta", thinking: block.thinking },
        { type: "signature_delta", signature: "c2lnbmVk" },
      ],
      full: { ...block, signature: "c2lnbmVk" },
    };
  }
  const toolID = block.id ?? `toolu_${id}_${index}`;
  return {
    start: { type: "tool_use", id: toolID, name: block.name, input: {} },
    deltas: [{
      type: "input_json_delta",
      partial_json: JSON.stringify(block.input),
    }],
    full: { ...block, id: toolID },
  };
}

/** The Messages API with scripted answers; it accepts any key. */
export function modelServer(script: (request: ModelRequest) => Reply) {
  const requests: ModelRequest[] = [];
  let count = 0;
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (http) => {
    const { pathname } = new URL(http.url);
    if (http.method !== "POST" || !pathname.startsWith("/v1/messages")) {
      await http.body?.cancel();
      return Response.json({
        type: "error",
        error: { type: "not_found_error", message: "none" },
      }, { status: 404 });
    }
    const request: ModelRequest = await http.json();
    if (pathname.endsWith("/count_tokens")) {
      return Response.json({ input_tokens: 10 });
    }
    requests.push(request);
    const id = `${++count}`;
    const { blocks, hold } = script(request);
    const parts = blocks.map((block, index) => wire(block, index, id));
    const stop = blocks.some(({ type }) => type === "tool_use")
      ? "tool_use"
      : "end_turn";
    const message = {
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      model: request.model,
      stop_sequence: null,
    };
    if (!request.stream) {
      await hold;
      return Response.json({
        ...message,
        content: parts.map(({ full }) => full),
        stop_reason: stop,
        usage,
      });
    }
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: { type: string } & Record<string, unknown>) =>
          controller.enqueue(encoder.encode(
            `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          ));
        try {
          send({
            type: "message_start",
            message: { ...message, content: [], stop_reason: null, usage },
          });
          for (const [index, part] of parts.entries()) {
            send({
              type: "content_block_start",
              index,
              content_block: part.start,
            });
            for (const [at, delta] of part.deltas.entries()) {
              if (
                hold && index === parts.length - 1 &&
                at === part.deltas.length - 1
              ) {
                await hold;
              }
              send({ type: "content_block_delta", index, delta });
            }
            send({ type: "content_block_stop", index });
          }
          send({
            type: "message_delta",
            delta: { stop_reason: stop, stop_sequence: null },
            usage: { output_tokens: 5 },
          });
          send({ type: "message_stop" });
          controller.close();
        } catch { /* The client went away. */ }
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  return {
    url: `http://127.0.0.1:${server.addr.port}`,
    requests,
    [Symbol.asyncDispose]: () => server.shutdown(),
  };
}
