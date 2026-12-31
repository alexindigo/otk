// SPDX-License-Identifier: LGPL-3.0-only
/** A local Responses API whose replies follow the last user message.
 *
 * `say <text>` streams the text, `think <text>` streams reasoning first,
 * `run <command>` calls the shell tool and reports its result, `patch <path>`
 * creates a file, `escalate <command>` asks to leave the sandbox, `ask
 * <question>` asks the user, and `hold` streams until the test releases it. */
type Item = {
  type?: string;
  role?: string;
  content?: { type: string; text?: string }[];
  name?: string;
  call_id?: string;
  output?: unknown;
};
type ModelRequest = {
  input: Item[];
  tools?: { type: string; name?: string }[];
  model?: string;
  reasoning?: { effort?: string } | null;
};

const encoder = new TextEncoder();

function lastUserText(input: readonly Item[]): string {
  const message = input.findLast((item) =>
    item.type === "message" && item.role === "user"
  );
  return message?.content?.findLast((part) => part.text)?.text ?? "";
}

function toolOutput(input: readonly Item[]): boolean {
  const user = input.findLastIndex((item) =>
    item.type === "message" && item.role === "user"
  );
  return input.slice(user + 1).some((item) =>
    item.type === "function_call_output" ||
    item.type === "custom_tool_call_output"
  );
}

function shellCall(request: ModelRequest, command: string) {
  const names = new Set(request.tools?.map((tool) => tool.name));
  return names.has("exec_command")
    ? {
      name: "exec_command",
      arguments: { cmd: command, yield_time_ms: 20000 },
    }
    : names.has("shell_command")
    ? { name: "shell_command", arguments: { command } }
    : { name: "shell", arguments: { command: ["bash", "-lc", command] } };
}

export function modelServer() {
  const requests: ModelRequest[] = [];
  let release = Promise.withResolvers<void>();
  let count = 0;

  function reply(request: ModelRequest): Response {
    const response = `resp-${++count}`;
    const prompt = lastUserText(request.input);
    const [verb, ...rest] = prompt.split(" ");
    const argument = rest.join(" ");
    const answered = toolOutput(request.input);
    const held = release.promise;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        function send(type: string, data: Record<string, unknown>) {
          if (cancelled) return;
          controller.enqueue(
            encoder.encode(
              `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
            ),
          );
        }
        function message(text: string, wait?: Promise<void>) {
          return stream(
            {
              type: "message",
              role: "assistant",
              id: `msg-${response}`,
              content: [{ type: "output_text", text }],
            },
            "response.output_text.delta",
            text,
            { content_index: 0 },
            wait,
          );
        }
        async function stream(
          item: Record<string, unknown>,
          event: string,
          text: string,
          index: Record<string, number>,
          wait?: Promise<void>,
        ) {
          const empty = {
            ...item,
            ...("content" in item && { content: [] }),
            ...("summary" in item && { summary: [] }),
          };
          send("response.output_item.added", { output_index: 0, item: empty });
          for (const [step, delta] of (text.match(/\S+\s*/g) ?? []).entries()) {
            if (step === 1) await wait;
            send(event, { item_id: item.id, output_index: 0, ...index, delta });
          }
          send("response.output_item.done", { output_index: 0, item });
        }
        send("response.created", { response: { id: response } });
        if (verb === "think") {
          await stream(
            {
              type: "reasoning",
              id: `rs-${response}`,
              summary: [{ type: "summary_text", text: "Weighing it up" }],
            },
            "response.reasoning_summary_text.delta",
            "Weighing it up",
            { summary_index: 0 },
          );
        }
        if (["run", "escalate", "patch"].includes(verb) && !answered) {
          // Codex takes a patch from the shell tool for models it does not know.
          const command = verb === "patch"
            ? `apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ${argument}\n+one\n+two\n*** End Patch\nEOF`
            : argument;
          const call = shellCall(request, command), { name } = call;
          const input = verb !== "escalate" ? call.arguments : {
            ...call.arguments,
            sandbox_permissions: "require_escalated",
            justification: "The test asked for it",
          };
          send("response.output_item.done", {
            output_index: 0,
            item: {
              type: "function_call",
              id: `fc-${response}`,
              call_id: `call-${response}`,
              name,
              arguments: JSON.stringify(input),
            },
          });
        } else if (verb === "ask" && !answered) {
          send("response.output_item.done", {
            output_index: 0,
            item: {
              type: "function_call",
              id: `fc-${response}`,
              call_id: `call-${response}`,
              namespace: "message_user",
              name: "request_user_input",
              arguments: JSON.stringify({
                questions: [{
                  id: "choice",
                  header: "Choice",
                  question: argument,
                  options: [
                    { label: "Red", description: "Warm" },
                    { label: "Blue", description: "Cold" },
                  ],
                }],
              }),
            },
          });
        } else if (verb === "hold") await message("Holding on now", held);
        else if (verb === "say" || verb === "think") await message(argument);
        else {await message(
            answered ? "The tool finished" : "Hello from the model",
          );}
        send("response.completed", {
          response: {
            id: response,
            usage: {
              input_tokens: 40,
              input_tokens_details: { cached_tokens: 10 },
              output_tokens: 7,
              output_tokens_details: { reasoning_tokens: 2 },
              total_tokens: 47,
            },
          },
        });
        if (!cancelled) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }

  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (request) => {
    if (!new URL(request.url).pathname.endsWith("/responses")) {
      return new Response("Not found", { status: 404 });
    }
    const body: ModelRequest = await request.json();
    requests.push(body);
    return reply(body);
  });
  return {
    requests,
    url: `http://127.0.0.1:${server.addr.port}/v1`,
    release() {
      release.resolve();
      release = Promise.withResolvers<void>();
    },
    stop: () => server.shutdown(),
  };
}

export function codexConfig(url: string, extra = ""): string {
  return `model = "scripted-model"
model_provider = "scripted"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
model_reasoning_effort = "medium"
${extra}
[model_providers.scripted]
name = "Scripted"
base_url = "${url}"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`;
}
