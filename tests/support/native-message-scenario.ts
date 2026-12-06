// SPDX-License-Identifier: LGPL-3.0-only
import { serve } from "./http.ts";
import { resources } from "./resources.ts";
import { helperParent } from "./helper-parent.ts";
import { type BrowserNative, browserScenarioPath } from "./browser-native.ts";
import type { Profile } from "./fixture-control.ts";
import { nativeRenderEndingControl } from "./native-render-ending.ts";

/** Observe/hold actual stock HTTP/SSE; never synthesize a successful outcome. */
export async function nativeMessageScenario(
  oc: BrowserNative,
  profile: Profile,
) {
  const helper = profile === "messages-helper-pages"
    ? await helperParent(oc)
    : undefined;
  const render = profile === "messages-render-stability"
    ? nativeRenderEndingControl()
    : undefined;
  let sessionID: string | undefined,
    holding = !!helper,
    streamCount = 0,
    cutStreams = 0,
    refusedStreams = 0,
    lost = 0,
    deltas = 0,
    childReads = 0,
    fail = profile.endsWith("-retry");
  const reads: string[] = [],
    events: { type: string; sessionID?: string; messageID?: string }[] = [],
    points: string[] = [],
    snapshots: string[] = [],
    assistants = new Set<string>(),
    streams = new Set<TransformStreamDefaultController<string>>();
  const held = Promise.withResolvers<void>();
  const mutations: string[] = [];
  const mutationDetails: string[] = [];
  let mutationGate: PromiseWithResolvers<void> | undefined;
  let mutationPath: string | undefined;
  let rejectRevert = false;
  const release = () => {
    holding = false;
    held.resolve();
    mutationGate?.resolve();
    render?.release();
    cutStreams = refusedStreams = 0;
  };
  function cutEventStreams(): number {
    const count = streams.size;
    for (const stream of streams) stream.terminate();
    streams.clear();
    return count;
  }
  function refuseEventStream(): Response | undefined {
    if (!render?.blocksEventStream()) return;
    refusedStreams++;
    return new Response("Native render event owner unavailable", {
      status: 503,
    });
  }
  resources().defer("release native message read", release);
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req) => {
      const actual = new URL(req.url), url = new URL(req.url);
      url.pathname = browserScenarioPath(oc, url.pathname, req.method);
      reads.push(url.pathname);
      if (profile === "revert-native") {
        const operation = url.pathname.split("/").at(-1)!;
        if (
          req.method === "DELETE" ||
          (req.method !== "GET" &&
            ["abort", "revert", "unrevert", "summarize"].includes(operation))
        ) {
          mutationDetails.push(
            `${operation === "unrevert" ? "POST" : req.method} ${url.pathname}`,
          );
        }
        if (operation === "summarize" && rejectRevert) {
          return Response.json({
            name: "CompactFailure",
            data: { message: "Compact refused" },
          }, { status: 500 });
        }
        if (
          req.method !== "GET" &&
          ["abort", "revert", "unrevert"].includes(operation)
        ) {
          mutations.push(operation);
          if (operation === mutationPath) await mutationGate?.promise;
          if (operation === "revert" && rejectRevert) {
            return Response.json({
              _tag: "SessionBusyError",
              sessionID: url.pathname.split("/")[2],
            }, { status: 409 });
          }
        }
        return await fetch(
          new Request(new URL(actual.pathname + actual.search, oc.url), req),
        );
      }
      // browserScenarioPath normalizes V2 /api/event to the V1 vocabulary.
      const eventStream = !helper && url.pathname === "/global/event";
      if (eventStream) {
        const refused = refuseEventStream();
        if (refused) return refused;
      }
      if (
        helper && holding &&
        url.pathname === `/session/${helper.child.nativeID}/message`
      ) {
        childReads++;
        await held.promise;
      }
      const point = sessionID &&
        url.pathname.startsWith(`/session/${sessionID}/message/`) &&
        req.method === "GET";
      const response = await fetch(
        new Request(new URL(actual.pathname + actual.search, oc.url), req),
      );
      if (point) {
        const snapshot = await response.clone().json();
        // V2 also point-reads delivered user messages. Only assistant replacement
        // reads belong to this recovery fault/observation contract.
        if (
          oc.kind === "opencode-v2-server" && snapshot.data.type !== "assistant"
        ) return response;
        points.push(url.pathname);
        if (fail) {
          fail = false;
          await response.body?.cancel();
          return Response.json({ message: "Checkpoint unavailable" }, {
            status: 503,
          });
        }
        const parts = oc.kind === "opencode-v2-server"
          ? snapshot.data.content
          : snapshot.parts;
        snapshots.push(
          parts.filter((p: { type: string }) => p.type === "text").map(
            (p: { text: string }) => p.text,
          ).join("").trim(),
        );
      }
      if (!eventStream) return response;
      // A request already fetching upstream at the cut must not claim the
      // replacement stream either.
      const refused = refuseEventStream();
      if (refused) {
        await response.body?.cancel();
        return refused;
      }
      if (!response.body) return response;
      streamCount++;
      let pending = "";
      const headers = new Headers(response.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(
        response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
          new TransformStream<string, string>({
            start(c) {
              streams.add(c);
            },
            transform(chunk, c) {
              pending += chunk;
              let end: number;
              while ((end = pending.indexOf("\n\n")) >= 0) {
                const frame = pending.slice(0, end);
                pending = pending.slice(end + 2);
                const data = frame.split("\n").filter((l) =>
                  l.startsWith("data:")
                ).map((l) => l.slice(5).trim()).join("\n");
                let drop = false;
                if (data) {
                  const envelope = JSON.parse(data),
                    event = envelope.payload ?? envelope,
                    part = event.properties?.part,
                    info = event.properties?.info;
                  if (render) {
                    if (!render.drop(event)) c.enqueue(frame + "\n\n");
                    continue;
                  }
                  if (oc.kind === "opencode-v2-server") {
                    const detail = event.data;
                    if (events.length < 256) {
                      events.push({
                        type: event.type,
                        sessionID: detail?.sessionID,
                        messageID: detail?.assistantMessageID,
                      });
                    }
                    if (event.type === "session.step.started") {
                      assistants.add(detail.assistantMessageID);
                    }
                    if (
                      /^session\.(text|reasoning)\.(started|ended)$/.test(
                        event.type,
                      ) && detail.sessionID === sessionID &&
                      assistants.has(detail.assistantMessageID)
                    ) {
                      lost++;
                      drop = true;
                    }
                    if (
                      /^session\.(text|reasoning)\.delta$/.test(event.type) &&
                      detail.sessionID === sessionID
                    ) deltas++;
                  }
                  if (
                    event.type === "message.updated" &&
                    info?.role === "assistant"
                  ) assistants.add(info.id);
                  if (
                    event.type === "message.part.updated" &&
                    part?.sessionID === sessionID &&
                    assistants.has(part.messageID) &&
                    (part.type === "text" || part.type === "reasoning")
                  ) {
                    lost++;
                    drop = true;
                  }
                  if (
                    event.type === "message.part.delta" &&
                    event.properties?.sessionID === sessionID
                  ) deltas++;
                }
                if (!drop) {
                  c.enqueue(frame + "\n\n");
                }
              }
            },
            flush(c) {
              streams.delete(c);
            },
          }),
        ).pipeThrough(new TextEncoderStream()),
        { status: response.status, headers },
      );
    },
  );
  resources().defer("native message proxy", () => proxy.shutdown());
  return {
    port: proxy.addr.port,
    url: `http://127.0.0.1:${proxy.addr.port}`,
    observe: () => ({
      helper,
      reads,
      events,
      holding,
      streamCount,
      lost,
      deltas,
      points,
      snapshots,
      childReads,
      mutations,
      mutationDetails,
      render: render && { ...render.observe(), cutStreams, refusedStreams },
    }),
    release,
    control(action: "hold" | "release" | "freeze" | "thaw", id?: string) {
      if (render) {
        if (action === "hold") render.scope(id);
        else if (action === "freeze") {
          if (id === "owner-loss" && !streams.size) {
            throw new Error("Native render event owner is not connected");
          }
          render.arm(id);
          if (id === "owner-loss") cutStreams = cutEventStreams();
        } else if (action === "release") release();
        else throw new Error("Unsupported native render action");
        return;
      }
      if (profile === "revert-native") {
        if (action === "hold") {
          if (!["revert", "unrevert"].includes(id ?? "")) {
            throw new Error("Unknown revert gate");
          }
          mutationPath = id;
          mutationGate = Promise.withResolvers<void>();
        } else if (action === "release") {
          mutationGate?.resolve();
          mutationPath = undefined;
        } else if (action === "freeze") rejectRevert = true;
        else if (action === "thaw") rejectRevert = false;
        return;
      }
      if (action === "release") release();
      else if (action === "hold") sessionID = id;
      else if (action === "freeze") cutEventStreams();
      else throw new Error("Unsupported native message action");
    },
  };
}
