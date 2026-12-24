// SPDX-License-Identifier: LGPL-3.0-only
import { parseJsonRecord } from "@otk/json";

const [scenario, releasePath, action] = Deno.args;
let stopReading = false;
const home = Deno.env.get("HOME")!;
const encoder = new TextEncoder();
const writer = Deno.stdout.writable.getWriter();
const child = "3d0bec90-fbd7-4367-83fa-ef317236853b";
const nestedToolCallId = `${child}:fixture-shell`;
const pendingApprovals = new Map<
  string,
  PromiseWithResolvers<Record<string, unknown>>
>();
const running = new Map<string, AbortController>();

interface SavedSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string;
  readonly updates: Record<string, unknown>[];
  mode: string;
  model: string;
  thought: string;
}

function file(sessionId: string) {
  if (!/^[\da-f-]+$/i.test(sessionId)) {
    throw new TypeError("Invalid fixture session ID");
  }
  return `${home}/${sessionId}.session.json`;
}

async function save(session: SavedSession) {
  await Deno.writeTextFile(file(session.sessionId), JSON.stringify(session));
}

async function load(sessionId: string): Promise<SavedSession> {
  const session = parseJsonRecord(await Deno.readTextFile(file(sessionId)));
  return session as unknown as SavedSession;
}

function config(session: SavedSession) {
  const select = (
    id: string,
    category: string,
    currentValue: string,
    choices: string[],
  ) => ({
    id,
    category,
    name: category,
    type: "select",
    currentValue,
    options: choices.map((value) => ({ value, name: value })),
  });
  return {
    configOptions: [
      select("selected-mode", "mode", session.mode, ["build", "plan"]),
      select("selected-model", "model", session.model, ["small", "large"]),
      select("thought_level", "thought_level", session.thought, [
        "low",
        "high",
      ]),
    ],
  };
}

async function send(frame: Record<string, unknown>) {
  await writer.write(
    encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\r\n`),
  );
}

function chunk(sessionUpdate: string, value: string) {
  return { sessionUpdate, content: { type: "text", text: value } };
}

function publish(sessionId: string, update: Record<string, unknown>) {
  return send({ method: "session/update", params: { sessionId, update } });
}

async function waitForRelease(signal: AbortSignal, path = releasePath) {
  while (!signal.aborted) {
    try {
      await Deno.stat(path);
      return;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const approvalOptions = [
  { optionId: "once", name: "Allow once", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

async function approval(
  sessionId: string,
  update: Record<string, unknown>,
  options = approvalOptions,
) {
  const id = crypto.randomUUID();
  const pending = Promise.withResolvers<Record<string, unknown>>();
  pendingApprovals.set(id, pending);
  await send({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: update,
      options,
    },
  });
  try {
    return parseJsonRecord((await pending.promise).outcome);
  } finally {
    pendingApprovals.delete(id);
  }
}

const gatedPrompt = /^gated (allowed|human-only|unanswerable)\b/;

async function append(path: string) {
  await Deno.writeTextFile(path, "x", { append: true });
}

/**
 * Runs one tool after an approval. "Always" comes first and is remembered, so
 * that an answer picked carelessly shows. The request also ends when the test
 * creates the session's end file.
 */
async function gatedTool(
  sessionId: string,
  automation: string,
  push: (update: Record<string, unknown>) => Promise<void>,
  signal: AbortSignal,
): Promise<string> {
  const call = {
    toolCallId: automation === "human-only"
      ? `interaction_${crypto.randomUUID()}`
      : crypto.randomUUID(),
    kind: "execute",
    title: "Gated tool",
    rawInput: { command: "gated command" },
  };
  const saved = `${releasePath}-always`;
  await push({ ...call, sessionUpdate: "tool_call", status: "in_progress" });
  const remembered = await Deno.stat(saved).then(() => true, () => false);
  if (!remembered) {
    const ended = new AbortController();
    const selected = await Promise.race([
      approval(
        sessionId,
        call,
        automation === "unanswerable"
          ? [{ optionId: "later", name: "Later", kind: "future_kind" }]
          : [
            { optionId: "always", name: "Always", kind: "allow_always" },
            { optionId: "never", name: "Never", kind: "reject_always" },
            ...approvalOptions,
          ],
      ),
      waitForRelease(
        AbortSignal.any([ended.signal, signal]),
        `${releasePath}-end-${sessionId}`,
      ).then(() => ({ outcome: "ended", optionId: undefined })),
    ]);
    ended.abort();
    if (selected.outcome === "ended" && !signal.aborted) return "end_turn";
    if (selected.optionId === "always") await append(saved);
    else if (selected.optionId !== "once") {
      await push({
        toolCallId: call.toolCallId,
        sessionUpdate: "tool_call_update",
        status: "failed",
      });
      return signal.aborted ? "cancelled" : "refusal";
    }
  }
  await append(`${releasePath}-runs`);
  await push({
    toolCallId: call.toolCallId,
    sessionUpdate: "tool_call_update",
    status: "completed",
    rawOutput: { exitCode: 0, combinedOutput: "Gated output" },
  });
  return "end_turn";
}

/** The text of each prompt block, in order. */
function promptTexts(params: Record<string, unknown>): string[] {
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  return blocks.map((block) => String(parseJsonRecord(block).text));
}

async function prompt(session: SavedSession, texts: readonly string[]) {
  const input = texts.join("");
  const sessionId = session.sessionId;
  const controller = new AbortController();
  running.set(sessionId, controller);
  const updates: Record<string, unknown>[] = texts.map((value) =>
    chunk("user_message_chunk", value)
  );
  const push = async (update: Record<string, unknown>) => {
    updates.push(update);
    await publish(sessionId, update);
  };
  try {
    const greeting = input.endsWith("-second") ? "Second 🐕" : "First 🐈";
    await push(chunk("agent_message_chunk", greeting));
    if (
      ["admission-and-stream", "mid-turn-watch", "abort"].includes(scenario) ||
      ((scenario === "blocked-cancel" || scenario === "streaming-write-loss") &&
        !input.endsWith("-second")) ||
      scenario === "abort-fence"
    ) {
      const path = scenario === "abort-fence" && input.endsWith("-second")
        ? `${releasePath}-second`
        : releasePath;
      await waitForRelease(controller.signal, path);
    }
    if (scenario === "backpressure") {
      for (let sent = 0; sent < 2500 && !controller.signal.aborted; sent++) {
        await push(chunk("agent_message_chunk", "x"));
      }
      await waitForRelease(
        controller.signal,
        input.endsWith("-second") ? `${releasePath}-second` : releasePath,
      );
    }
    if (controller.signal.aborted) {
      session.updates.push(...updates);
      await save(session);
      return { stopReason: "cancelled" };
    }
    if (
      [
        "approval",
        "runtime-restart",
        "reshaped-replay",
        "pull-watermark",
      ].includes(scenario) &&
      !input.endsWith("-second")
    ) {
      const toolCallId = scenario === "reshaped-replay"
        ? "fixture-shell"
        : nestedToolCallId;
      const started = {
        sessionUpdate: "tool_call",
        toolCallId,
        status: "in_progress",
        kind: "execute",
        title: "Fixture shell",
        rawInput: { command: "fixture command" },
      };
      if (scenario === "reshaped-replay") {
        await push(chunk("agent_message_chunk", " in chunks"));
      }
      await push(started);
      if (scenario !== "reshaped-replay") {
        const selected = await approval(sessionId, started);
        if (
          scenario === "runtime-restart" && selected.outcome === "cancelled"
        ) {
          await new Promise(() => {});
        }
        if (selected.outcome !== "selected" || selected.optionId !== "once") {
          return { stopReason: "refusal" };
        }
      }
      await push({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawOutput: { exitCode: 7, combinedOutput: "Fixture exit output" },
      });
    }
    const gated = gatedPrompt.exec(input)?.[1];
    const stopReason = gated
      ? await gatedTool(sessionId, gated, push, controller.signal)
      : "end_turn";
    await push(chunk("agent_message_chunk", " done."));
    session.updates.push(...updates);
    await save(session);
    return { stopReason };
  } finally {
    running.delete(sessionId);
  }
}

async function request(method: string, params: Record<string, unknown>) {
  if (method === "initialize") {
    if (params.protocolVersion !== 1) throw new Error("Unexpected version");
    await writer.write(
      encoder.encode("\r\nFixture banner, no authentication needed.\r\n"),
    );
    if (scenario === "stray-frames") {
      await writer.write(
        encoder.encode('[warn] ordinary diagnostic\n{"plain":"json"}\n'),
      );
    }
    return {
      protocolVersion: 1,
      agentInfo: { name: "Scripted fixture", version: "0.1.0" },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { list: {}, resume: {} },
      },
    };
  }
  if (method === "session/new") {
    const session: SavedSession = {
      sessionId: crypto.randomUUID(),
      cwd: String(params.cwd),
      title: "Fixture",
      updates: [],
      mode: "build",
      model: "small",
      thought: "low",
    };
    await save(session);
    return { sessionId: session.sessionId, ...config(session) };
  }
  if (method === "session/list") {
    if (scenario === "probe") {
      await writer.write(encoder.encode(
        "Open the following link to authenticate the ACP server: https://example.invalid/\r\n",
      ));
    }
    const sessions = [];
    for await (const entry of Deno.readDir(home)) {
      if (!entry.name.endsWith(".session.json")) continue;
      const session = await load(entry.name.replace(/\.session\.json$/, ""));
      sessions.push({
        sessionId: session.sessionId,
        cwd: session.cwd,
        title: session.title,
      });
      if (scenario === "stale-list") {
        await publish(session.sessionId, {
          sessionUpdate: "available_commands_update",
          availableCommands: [],
        });
        await publish(
          session.sessionId,
          chunk("agent_message_chunk", "Stale old content"),
        );
        await publish(session.sessionId, {
          sessionUpdate: "session_info_update",
          title: "Newer streamed title",
        });
      }
    }
    return { sessions };
  }
  const sessionId = String(params.sessionId);
  const session = await load(sessionId);
  switch (method) {
    case "session/prompt":
      return await prompt(session, promptTexts(params));
    case "session/load":
      for (
        const update of scenario === "reshaped-replay"
          ? coalescedReplay(session.updates)
          : session.updates
      ) await publish(sessionId, update);
      return config(session);
    case "session/resume":
      if (scenario === "resume-failure" && session.updates.length) {
        await publish(sessionId, {
          sessionUpdate: "available_commands_update",
          availableCommands: [],
        });
        await publish(
          sessionId,
          chunk("agent_message_chunk", "Stale old content"),
        );
        throw new Error("Fixture resume failed before the prompt");
      }
      return config(session);
    case "session/set_config_option": {
      const value = String(params.value);
      if (
        scenario === "option-failure" && params.configId === "selected-model"
      ) {
        throw new Error("Fixture option rejected");
      }
      if (params.configId === "selected-mode") session.mode = value;
      else if (params.configId === "selected-model") session.model = value;
      else if (params.configId === "thought_level") session.thought = value;
      else throw new Error("Unknown config option");
      await save(session);
      return config(session);
    }
    default:
      throw new Error("Unknown fixture request");
  }
}

function coalescedReplay(updates: Record<string, unknown>[]) {
  const output: Record<string, unknown>[] = [];
  for (const update of updates) {
    const last = output.at(-1);
    const kind = update.sessionUpdate;
    if (
      (kind === "agent_message_chunk" || kind === "user_message_chunk") &&
      last?.sessionUpdate === kind
    ) {
      const a = parseJsonRecord(last.content);
      const b = parseJsonRecord(update.content);
      output[output.length - 1] = chunk(kind, String(a.text) + String(b.text));
    } else if (
      kind === "tool_call_update" && last?.sessionUpdate === "tool_call" &&
      last.toolCallId === update.toolCallId
    ) {
      output[output.length - 1] = { ...last, ...update };
    } else {
      output.push(update);
    }
  }
  return output;
}

async function answer(
  id: string | number,
  method: string,
  params: Record<string, unknown>,
) {
  try {
    await send({ id, result: await request(method, params) });
  } catch (error) {
    await send({
      id,
      error: {
        code: error instanceof Deno.errors.NotFound ? -32002 : -32603,
        message: error instanceof Error ? error.message : "Fixture failed",
      },
    });
  }
}

function dispatch(line: string) {
  if (!line.trim()) return;
  const frame = parseJsonRecord(line);
  const params = parseJsonRecord(frame.params);
  const { id, method } = frame;
  if (
    typeof method === "string" &&
    (typeof id === "number" || typeof id === "string")
  ) {
    if (scenario === "blocked-cancel" && method === "session/prompt") {
      stopReading = !promptTexts(params).join("").endsWith("-second");
    }
    void answer(id, method, params).catch(() => {});
  } else if (method === "session/cancel" && scenario !== "runtime-restart") {
    running.get(String(params.sessionId))?.abort();
  } else if (typeof id === "string") {
    pendingApprovals.get(id)?.resolve(parseJsonRecord(frame.result));
  }
}

async function main() {
  if (action === "--version") {
    if (!Deno.env.get("HOME")?.endsWith("/acp-version-probe")) {
      throw new Error("Shared probe profile");
    }
    await writer.write(encoder.encode("fixture 0.1.0\n"));
    return;
  }
  if (action !== "acp") throw new TypeError("Unknown fixture invocation");
  let tail = "";
  for await (
    const data of Deno.stdin.readable.pipeThrough(new TextDecoderStream())
  ) {
    const complete = (tail + data).split("\n");
    tail = complete.pop()!;
    for (const line of complete) {
      dispatch(line);
      if (stopReading) await new Promise(() => {});
    }
  }
}

if (import.meta.main) await main();
