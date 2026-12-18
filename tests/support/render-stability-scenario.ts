// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl, join } from "@std/path";
import type { Harness, HarnessSink, TextPartIdentity } from "@otk/harness";
import type {
  AssistantMessage,
  ContentSession,
  Message,
  SessionMetadata,
} from "@otk/protocol";
import { startApplication } from "../../application.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { cfg, fixture } from "./config.ts";
import type { ControlRequest, Json, TestLease } from "./fixture-control.ts";
import { fixturePage } from "./message-pages.ts";
import { appendUtf8 } from "./render-stability-utf8.ts";
import { resources } from "./resources.ts";
import { testPublication } from "./transcript-publication.ts";
import { WsClient } from "./ws-client.ts";

/** A scriptable raw-text producer; projection, status settlement and wire are real core. */
export async function renderStabilityScenario() {
  const root = await fixture(), settings = cfg();
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = join(root, "state");
  const id = "tstv1-render-stability", messageID = "render-answer";
  const earlierMessageID = "render-earlier-answer";
  const session: ContentSession = {
    id,
    directory: root,
    projectID: "render-stability",
    title: "Render stability",
    archived: false,
    time: { created: 1, updated: 4 },
  };
  let entry: SessionMetadata = {
    id,
    directory: root,
    projectID: session.projectID,
    title: session.title,
    archived: false,
    timeCreated: 1,
    timeUpdated: 4,
    status: "idle",
    activityAuthority: "current",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const publication = testPublication(settings.messages);
  const part: TextPartIdentity = {
    id: "render-answer-text",
    kind: "text",
    synthetic: false,
  };
  let reply: AssistantMessage = {
    id: messageID,
    sessionID: id,
    role: "assistant",
    replyTo: "render-prompt",
    time: { created: 4 },
    agent: "fixture",
    model: { provider: "fixture", model: "scripted" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    parts: [],
  };
  function settledText(messageID: string, text: string) {
    return publication.partEnded(id, messageID, {
      ...part,
      id: `${messageID}-text`,
    }, text);
  }
  const history: Message[] = [{
    id: "render-earlier-prompt",
    sessionID: id,
    role: "user",
    time: { created: 1 },
    parts: [settledText("render-earlier-prompt", "First prompt")],
  }, {
    ...reply,
    id: earlierMessageID,
    replyTo: "render-earlier-prompt",
    time: { created: 2, completed: 2 },
    parts: [settledText(earlierMessageID, "An earlier **settled** reply.")],
  }, {
    id: "render-prompt",
    sessionID: id,
    role: "user",
    time: { created: 3 },
    parts: [settledText("render-prompt", "Stream the render stability corpus")],
  }];
  let sink!: HarnessSink;
  let phase: "ready" | "streaming" | "ended" = "ready";
  let deleted = false;
  function status(next: SessionMetadata["status"]): void {
    entry = {
      ...entry,
      status: next,
      activity: {
        work: { keys: next === "busy" ? [messageID] : [], fresh: true },
      },
    };
    sink.indexUpsert(entry);
  }
  const backend: Harness = {
    core: {
      kind: "external",
      version: "fixture",
      start(target) {
        sink = target;
        publication.bind(target.content);
        sink.connection("connected");
        sink.indexReset([entry]);
        sink.bootstrapComplete();
        return Promise.resolve();
      },
      stop() {
        publication.stop();
        return Promise.resolve();
      },
      subscriptions(sessionID, count) {
        if (sessionID === id) publication.subscriptions(id, count);
      },
      resumeTranscript: (sessionID, from) =>
        publication.replay.since(sessionID, from),
      identities: (ids) =>
        Promise.resolve(
          !deleted && ids.includes(id) ? [{ id, directory: root }] : [],
        ),
      getSession: () => Promise.resolve(session),
      createSession: () => Promise.resolve(session),
      listChildren: () => Promise.resolve([]),
      listSessions: (input) =>
        Promise.resolve({
          items: !deleted && input.directory === root && !input.parentID &&
              !input.before && (!input.query ||
                entry.title.toLowerCase().includes(input.query.toLowerCase()))
            ? [entry]
            : [],
          older: null,
          generation: "render-stability",
        }),
      listMessages: (sessionID, { before }) => {
        const messages = sessionID !== id || deleted
          ? []
          : phase === "ready"
          ? history
          : [...history, publication.overlay(reply)];
        return Promise.resolve({
          ...fixturePage(
            sessionID,
            messages,
            before,
            session,
            publication.replay.clock(sessionID),
          ),
          version: publication.replay.version(sessionID),
          turns: {
            "render-earlier-prompt": {
              boundary: { turnID: "render-earlier-prompt", complete: true },
            },
          },
        });
      },
    },
    capabilities: {},
  };
  const app = await startApplication(
    settings,
    InstanceRegistry.standalone(backend, publication),
    fromFileUrl(new URL("../../web/dist/", import.meta.url)),
  );
  const stop = resources().defer(
    "render stability application",
    () => app.stop(),
  );
  const port = app.server.addr.port;
  const url = `http://127.0.0.1:${port}`, client = new WsClient(url);
  // Only the browser acquires a live subscription to the test session.
  await client.connect(root);
  const baseline = await client.rpc<Record<string, Json>>("prefs.get", {});
  let lease: TestLease | undefined;
  const info = {
    root,
    url,
    nativeUrl: "",
    binary: "",
    version: "fixture",
    pids: [Deno.pid],
    ports: [port],
  };
  const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
  if (record) await Deno.writeTextFile(record, JSON.stringify(info));

  function startReply(): void {
    if (phase !== "ready") {
      throw new Error("Render stability reply already used");
    }
    if (!publication.subscribed(id)) {
      throw new Error("Open the render stability session before starting");
    }
    phase = "streaming";
    status("busy");
    publication.replyOpened(id, messageID);
    publication.publish(id, { op: "message.upsert", message: reply });
    publication.publish(id, {
      op: "part.upsert",
      messageID,
      part: publication.open(id, messageID, part, ""),
    });
  }
  function stepReply(text: string): void {
    if (phase !== "streaming") throw new Error("Render reply is not streaming");
    appendUtf8(text, (delta) => {
      if (!publication.append(id, messageID, part.id, delta)) {
        throw new Error("Render stability text rejected by publication");
      }
    });
  }
  async function endReply(target: string | undefined): Promise<void> {
    if (phase !== "streaming") throw new Error("Render reply is not streaming");
    // Each control supplies just its own terminal authority. In particular an
    // idle update must not rescue a missing message/error-driven flush.
    switch (target) {
      case "complete":
      case "aborted": {
        const raw = publication.source(part.id, id, messageID);
        if (raw === undefined) throw new Error("Missing render reply source");
        reply = target === "aborted"
          ? { ...reply, terminal: true, interrupted: true }
          : { ...reply, time: { ...reply.time, completed: 5 } };
        publication.publish(id, { op: "message.upsert", message: reply });
        // Retain the settled checkpoint for later reads, not as a live event.
        reply = { ...reply, parts: [settledText(messageID, raw)] };
        break;
      }
      case "error":
        session.error = "Scripted render stability error";
        publication.publish(id, { op: "session.error", error: session.error });
        break;
      case "idle":
        status("idle");
        break;
      case "owner-loss":
        sink.connection("reconnecting");
        break;
      case "delete":
        // Use the owned core tombstone port, not index eviction or a reply end.
        // The core observer emits the held tail ahead of index wire publication.
        if (
          !await sink.index?.applyDigest({
            id,
            revision: 1,
            summary: { state: "ready", revision: 1 },
            turns: { upsert: {}, remove: [] },
            deleted: { at: 5, how: "provider" },
          })
        ) throw new Error("Render stability tombstone rejected");
        deleted = true;
        break;
      default:
        throw new Error("Unknown render terminal target");
    }
    phase = "ended";
  }
  return {
    info,
    async dispatch(frame: ControlRequest): Promise<unknown> {
      if (
        "lease" in frame.params && frame.params.lease !== undefined &&
        frame.params.lease !== lease?.lease
      ) throw new Error("Foreign render stability lease");
      switch (frame.command) {
        case "beginTest":
          if (lease) throw new Error("Render stability fixture already leased");
          lease = { lease: crypto.randomUUID(), directory: root, baseline };
          return lease;
        case "endTest":
          lease = undefined;
          return null;
        case "observe":
          return {
            session: id,
            earlierMessageID,
            messageID,
            partID: part.id,
            subscribed: publication.subscribed(id),
          };
        case "productRpc":
          return await client.rpc(frame.params.method, frame.params.params);
        case "scenario": {
          const { action, text, target } = frame.params;
          if (action === "render-start") startReply();
          else if (action === "render-step" && text !== undefined) {
            stepReply(text);
          } else if (action === "render-end") await endReply(target);
          else throw new Error("Action outside render stability fixture");
          return null;
        }
        case "stop":
          await client.close();
          await stop();
          return null;
        default:
          throw new Error("Command outside render stability fixture");
      }
    },
  };
}
