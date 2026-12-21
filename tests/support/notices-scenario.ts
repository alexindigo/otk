// SPDX-License-Identifier: LGPL-3.0-only
import { observedMessageFact } from "./transcript-observation.ts";
import {
  mapMessage,
  type NativeMessage,
  nativeMessageFact,
} from "@otk/harness-opencode-v2-server";
import { fixture } from "./config.ts";
import { inboxBrowserFixture } from "./inbox-browser.ts";
import { helperModelFixture } from "./helper-model-fixture.ts";
import { WsClient } from "./ws-client.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { scriptedTranscript } from "./native-testing.ts";
import type { ControlRequest, Json, TestLease } from "./fixture-control.ts";
import type { Message, NativeSourceView } from "@otk/protocol";
const helperTitles = [
  "Write lifetime regression coverage",
  "Implement owner-bound private teardown",
];

function failedHelperRecords(): NativeMessage[] {
  return helperTitles.map((description, index) => {
    const childID = `ses_junior${index}`;
    return {
      id: `msg_failed${index}`,
      type: "synthetic",
      description,
      text:
        `<subagent sessionID="${childID}" state="error" description="${description}">\nModel unavailable: openai/gpt-6.2-sol\n</subagent>`,
      metadata: {
        source: "subagent",
        agent: "junior",
        state: "error",
        childID,
      },
      time: { created: 2000 + index },
    };
  });
}

/** The external presentation fixture aliases the real hosted session identity. */
export async function retainedNoticeMessages(
  sessionID: string,
): Promise<Message[]> {
  const records = await scriptedTranscript("opcv2-ses_fixture", [{
    type: "form.created",
    data: {
      form: {
        id: "frm_fixture",
        metadata: { kind: "question" },
        sessionID: "ses_fixture",
        title: "Choose a direction",
      },
    },
  }, {
    type: "form.cancelled",
    created: 2800,
    data: { id: "frm_fixture", sessionID: "ses_fixture" },
  }, {
    type: "session.retry.scheduled",
    id: "evt_retry",
    created: 2790,
    metadata: { parentID: "msg_retry" },
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: "msg_retry",
      attempt: 2,
      at: 30000,
      error: {
        type: "provider",
        message: "Provider temporarily unavailable",
      },
    },
  }], ["request:frm_fixture", "record:evt_retry"]);
  return records.map(function present(message) {
    return { ...message, sessionID };
  });
}

export async function noticesScenario(scene?: "helper-model") {
  const root = await fixture(),
    sessionID = "tstv1-otk",
    limit = "The usage limit has been reached";
  const body =
    "**Result**\n\n| Check | Result |\n| --- | --- |\n| Records | Kept |";
  const raw: NativeMessage[] = [
    {
      id: "msg_system",
      type: "system",
      text: "Available tool catalog updated.",
      description: "Instructions updated: codemode",
      time: { created: 1000 },
    },
    {
      id: "msg_failed",
      type: "synthetic",
      text:
        `<subagent sessionID="ses_child" state="error" description="Inspect fixture">\n${limit}\n</subagent>`,
      description: "Inspect fixture",
      metadata: {
        source: "subagent",
        agent: "junior",
        state: "error",
        childID: "ses_child",
      },
      time: { created: 2000 },
    },
    {
      id: "msg_parent",
      type: "assistant",
      agent: "build",
      model: { id: "scripted", providerID: "fake" },
      content: [],
      error: { type: "provider.quota", message: limit },
      time: { created: 2100, completed: 2200 },
    },
    {
      id: "msg_result",
      type: "assistant",
      agent: "build",
      model: { id: "scripted", providerID: "fake" },
      time: { created: 2300, completed: 2400 },
      content: [
        {
          type: "tool",
          id: "delegate",
          name: "subagent",
          time: { created: 2300, completed: 2310 },
          state: {
            status: "completed",
            input: { agent: "junior", description: "Foreground result" },
            metadata: { sessionID: "ses_child", status: "completed" },
            content: [{
              type: "text",
              text:
                `<subagent sessionID="ses_child" state="completed">\n${body}\n</subagent>`,
            }],
          },
        },
        {
          type: "tool",
          id: "execute",
          name: "execute",
          time: { created: 2320, completed: 2330 },
          state: {
            status: "completed",
            input: { code: "await tools.read({ path: 'missing' })" },
            metadata: {
              error: true,
              toolCalls: [{
                tool: "read",
                status: "error",
                input: { path: "missing" },
              }],
            },
            content: [{ type: "text", text: "No such file: missing" }],
          },
        },
      ],
    },
    {
      id: "msg_shell",
      type: "shell",
      shellID: "sh_fixture",
      command: "exit 7",
      status: "exited",
      exit: 7,
      time: { created: 2500, completed: 2600 },
      output: {
        output: "Process output",
        size: 14,
        cursor: 14,
        truncated: false,
      },
    },
    {
      id: "msg_goal",
      type: "synthetic",
      text: "Goal continuation",
      time: { created: 2700 },
    },
    {
      id: "msg_idle",
      type: "idle",
      outcome: "failed",
      error: { type: "provider.quota", message: limit },
      time: { created: 2750 },
    },
    {
      id: "msg_model",
      type: "model-switched",
      model: { providerID: "fake", id: "scripted", variant: "high" },
      previous: { providerID: "fake", id: "scripted" },
      time: { created: 2760 },
    },
    {
      id: "msg_move",
      type: "location-switched",
      location: { directory: "/project/destination" },
      previous: { location: { directory: "/project" } },
      time: { created: 2770 },
    },
    {
      id: "msg_compaction",
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "**Compaction summary**",
      tokens: {
        input: 400000,
        output: 2800,
        reasoning: 100,
        cache: { read: 39000, write: 700 },
      },
      time: { created: 2780 },
    },
    {
      id: "msg_retry",
      type: "assistant",
      agent: "build",
      model: { providerID: "fake", id: "scripted" },
      content: [],
      retry: {
        attempt: 2,
        at: Date.now() + 30000,
        error: {
          type: "provider",
          message: "Provider temporarily unavailable",
        },
      },
      time: { created: 2790 },
    },
  ];
  const sources = new Map<string, NativeSourceView>();
  const messages = (scene === "helper-model" ? failedHelperRecords() : raw).map(
    (message, order) => {
      const native = mapMessage(message, sessionID, { order: order + 1 });
      const published = observedMessageFact(
        sessionID,
        nativeMessageFact(structuredClone(native)),
      );
      for (const part of published.parts) {
        if (part.kind !== "external" || !part.source?.ref) continue;
        const original = native.parts.find((candidate) =>
          candidate.id === part.id
        );
        const source = original?.kind === "external"
          ? original.source
          : undefined;
        if (
          !source || source.preview === undefined || source.bytes === undefined
        ) {
          continue;
        }
        sources.set(part.source.ref, {
          kind: source.kind,
          preview: source.preview,
          bytes: source.bytes,
          truncated: !!source.truncated,
        });
      }
      return published;
    },
  );
  if (!scene) messages.push(...await retainedNoticeMessages(sessionID));
  const bySession = { [sessionID]: messages as Message[] };
  const f = scene === "helper-model"
    ? await helperModelFixture(root, sessionID, bySession)
    : await inboxBrowserFixture(root, [], bySession, undefined, undefined, {
      now: Date.now,
      capabilities: {
        source: {
          getSource(id, ref) {
            const source = id === sessionID ? sources.get(ref) : undefined;
            if (!source) {
              return Promise.reject(new Error("Missing fixture source"));
            }
            return Promise.resolve(source);
          },
        },
      },
    });
  if (scene === "helper-model") {
    helperTitles.forEach((title, index) =>
      f.add({
        ...f.entries[0],
        id: `opcv2-ses_junior${index}`,
        parentID: sessionID,
        title,
      })
    );
  } else {
    f.add({
      ...f.entries[0],
      id: "opcv2-ses_child",
      parentID: sessionID,
      title: "Inspect fixture",
    });
  }
  const client = new WsClient(f.url);
  await client.connect(f.entries[0].directory);
  if (scene === "helper-model") {
    for (const instance of ["p-0123456789abcdef0123", "host"]) {
      const location = { instance, directory: f.entries[0].directory };
      await client.rpc("catalogs.watch", location);
      await client.rpc("catalogs.demand", {
        ...location,
        kinds: ["models"],
        intent: "consumer",
      });
    }
  }
  await client.rpc("prefs.set", { key: "theme", value: "otk-dark" });
  const baseline = await client.rpc<Record<string, Json>>("prefs.get", {});
  const info = {
    root,
    url: f.url,
    nativeUrl: "",
    binary: nativeBinary,
    version: nativeVersion,
    pids: [Deno.pid],
    ports: [Number(new URL(f.url).port)],
  };
  const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
  if (record) await Deno.writeTextFile(record, JSON.stringify(info));
  let lease: TestLease | undefined;
  return {
    info,
    async dispatch(frame: ControlRequest): Promise<unknown> {
      if (
        "lease" in frame.params && frame.params.lease !== undefined &&
        frame.params.lease !== lease?.lease
      ) throw new Error("Foreign notices lease");
      switch (frame.command) {
        case "beginTest":
          lease = { lease: crypto.randomUUID(), directory: root, baseline };
          return lease;
        case "endTest":
          lease = undefined;
          return null;
        case "observe":
          return { frames: client.frames };
        case "productRpc":
          return await client.rpc(frame.params.method, frame.params.params);
        case "stop":
          await client.close();
          await f.app.stop();
          return null;
        default:
          throw new Error("Command outside notices scenario");
      }
    },
  };
}
