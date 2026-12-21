// SPDX-License-Identifier: LGPL-3.0-only
import { serve } from "./http.ts";
import { resources } from "./resources.ts";
import { FreezeProxy } from "./freeze-proxy.ts";
import {
  type BrowserNative,
  browserNativeID,
  browserScenarioPath,
} from "./browser-native.ts";
import type { Profile } from "./fixture-control.ts";
import {
  V1AssistantClockHold,
  type V1AssistantClockStream,
} from "./v1-assistant-clock-hold.ts";

const heartbeat = new TextEncoder().encode(": fixture heartbeat\n\n");

function keepEventStreamAlive(
  body: ReadableStream<Uint8Array>,
  intervalMs: number,
) {
  const reader = body.getReader();
  let atBoundary = false, previous = 0;
  let timer: ReturnType<typeof setInterval>;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => {
        if (atBoundary && (controller.desiredSize ?? 0) > 0) {
          controller.enqueue(heartbeat);
        }
      }, intervalMs);
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          clearInterval(timer);
          controller.close();
          return;
        }
        const bytes = next.value;
        if (bytes.length) {
          // Do not splice a comment into a native SSE event split by fetch.
          const last = bytes[bytes.length - 1];
          atBoundary = last === 10 && (bytes.at(-2) ?? previous) === 10;
          previous = last;
        }
        controller.enqueue(bytes);
      } catch (error) {
        clearInterval(timer);
        controller.error(error);
      }
    },
    cancel(reason) {
      clearInterval(timer);
      return reader.cancel(reason);
    },
  });
}

/** Native-side faults belong to the Deno fixture, never browser routing. */
export function transportScenario(oc: BrowserNative, profile: Profile) {
  const heartbeatTimeout =
    ["transport-freeze", "transport-stall"].includes(profile) ? 2 : undefined;
  // Stock V1 sends heartbeats every 10 s. Keep the full-freeze fixture's
  // stream healthy under its shortened watchdog until the proxy freezes.
  const paceFrozenStream = profile === "transport-freeze" &&
    oc.kind === "opencode-v1";
  const v1Enrichment = profile === "transport-enrichment" &&
    oc.kind === "opencode-v1";
  let v1ClockHold: V1AssistantClockHold | undefined;
  let sessionID: string | undefined;
  let held = Promise.withResolvers<void>();
  let holding = false, entered = false, reads = 0, effects = 0;
  let shellReceipt: unknown;
  let clockAborts = 0, stripped = 0, permissionAcceptedAt: number | undefined;
  let returnedAssistantPoints = 0;
  const promptPosts: string[] = [];
  const refuseFirstPrompt = profile === "transport-draft-prompt-rejection";
  const observePromptPosts = refuseFirstPrompt ||
    profile === "transport-interrupted-prompt";
  async function interruptPrompt(
    request: Request,
  ): Promise<Response | undefined> {
    const body = await request.clone().json();
    promptPosts.push(body.id ?? body.messageID);
    if (!holding || entered) return;
    entered = true;
    await held.promise;
    if (refuseFirstPrompt) {
      return Response.json({
        _tag: "InvalidRequestError",
        message: "The first prompt was rejected by the fixture.",
      }, { status: 400 });
    }
    // The test restarts OTK while this POST is parked. It never reaches native,
    // even if the proxy is released before the abandoned socket closes.
    return new Response(null, { status: 503 });
  }
  // transport-stall: open native event streams, and those currently stalled.
  // A stall keeps the socket open and forwards no bytes; later streams flow.
  const streams = new Set<() => void>();
  let stalled: Promise<void> | undefined, resume = () => {};
  let opened = 0, stalls = 0;
  const assistantMessages = new Set<string>();
  let enrichmentStream: TransformStreamDefaultController<string> | undefined;
  let historyCheck: { messageID: string; nextSessionID: string } | undefined;
  const historyOrder: string[] = [];
  function recordHistoryEdge(edge: string): void {
    if (!historyOrder.includes(edge)) historyOrder.push(edge);
  }
  function checkAssistantHistory(nextSessionID?: string): void {
    const [messageID] = assistantMessages;
    if (
      !holding || !sessionID || !nextSessionID || !enrichmentStream ||
      !messageID || assistantMessages.size !== 1 || historyCheck
    ) throw new Error("Expected one acquired assistant and a live V2 stream");
    historyCheck = { messageID, nextSessionID };
    // This native event is replay-only on 2.2.6. Inject the notification,
    // not a replacement body: the real check must acquire the persisted row.
    const event = {
      type: "session.message.content.updated",
      id: `evt_${crypto.randomUUID()}`,
      created: Date.now(),
      data: { sessionID, messageID, content: [] },
    };
    enrichmentStream.enqueue(`data: ${JSON.stringify(event)}\n\n`);
  }
  const release = () => {
    if (holding && historyCheck) recordHistoryEdge("a-point-release");
    holding = false;
    v1ClockHold?.release();
    held.resolve();
    freeze?.thaw();
    resume();
  };
  resources().defer("release native transport scenario", release);
  const proxy = (paceFrozenStream || [
      "transport-page",
      "transport-deleted-seen",
      "transport-shell",
      "transport-errors-http",
      "transport-errors-late",
      "transport-enrichment",
      "transport-stall",
      "transport-parked-send",
      "transport-interrupted-prompt",
      "transport-draft-prompt-rejection",
    ].includes(profile))
    ? serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const actual = new URL(request.url), url = new URL(request.url);
        url.pathname = browserScenarioPath(oc, url.pathname, request.method);
        if (
          observePromptPosts && request.method === "POST" &&
          (sessionID
            ? url.pathname ===
              `/session/${browserNativeID(sessionID)}/prompt_async`
            : refuseFirstPrompt &&
              /^\/session\/[^/]+\/prompt_async$/.test(url.pathname))
        ) {
          const interrupted = await interruptPrompt(request);
          if (interrupted) return interrupted;
        }
        if (
          profile === "transport-parked-send" && holding && !entered &&
          request.method === "GET" && sessionID &&
          url.pathname === `/session/${browserNativeID(sessionID)}`
        ) {
          entered = true;
          reads++;
          await held.promise;
          // The downstream pair was closed before releasing this handler.
          if (request.signal.aborted) {
            return new Response(null, {
              status: 503,
            });
          }
        }
        if (
          profile === "transport-deleted-seen" && holding && !entered &&
          request.method === "GET" &&
          url.pathname === `/session/${sessionID}` &&
          !url.searchParams.has("directory")
        ) {
          // Hold one owned identity exchange, not every GET of this route:
          // V2 also uses it when preparing DELETE. The released read sees 404.
          reads++;
          entered = true;
          await held.promise;
        }
        if (
          profile === "transport-errors-http" && request.method === "POST" &&
          url.pathname.endsWith("/shell")
        ) {
          effects++;
          return Response.json({
            name: "ProxyFailure",
            data: {
              message: "The shell endpoint is unavailable at this proxy.",
              ref: "proxy-http-only",
            },
          }, { status: 503 });
        }
        if (
          profile === "transport-page" && holding &&
          request.method === "GET" &&
          url.pathname === `/session/${sessionID}/message` &&
          (oc.kind === "opencode-v1" ||
            new URL(request.url).searchParams.get("limit") === "10")
        ) {
          reads++;
          entered = true;
          await held.promise;
        }
        if (
          historyCheck && request.method === "POST" &&
          url.pathname === `/session/${historyCheck.nextSessionID}/prompt_async`
        ) recordHistoryEdge("b-prompt-ingress");
        const forward = () =>
          fetch(
            new Request(oc.url + actual.pathname + actual.search, request),
          );
        let response = await (v1ClockHold?.parkPoint(
          request.method,
          url.pathname,
          request.signal,
          forward,
        ) ?? forward());
        if (
          paceFrozenStream && heartbeatTimeout !== undefined &&
          url.pathname === "/global/event" &&
          response.body &&
          response.headers.get("content-type")?.includes("text/event-stream")
        ) {
          const headers = new Headers(response.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          response = new Response(
            keepEventStreamAlive(response.body, heartbeatTimeout * 1000 / 4),
            { status: response.status, headers },
          );
        }
        if (
          (profile === "transport-shell" ||
            profile === "transport-errors-late") &&
          holding &&
          request.method === "POST" &&
          (url.pathname.endsWith("/shell") ||
            profile === "transport-errors-late" &&
              url.pathname.endsWith("/prompt_async"))
        ) {
          effects++;
          const bytes = await response.arrayBuffer();
          shellReceipt = {
            status: response.status,
            body: new TextDecoder().decode(bytes).slice(0, 8192),
            headers: [...response.headers],
          };
          if (
            profile === "transport-errors-late" &&
            oc.kind === "opencode-v2-server"
          ) {
            const sid = url.pathname.split("/")[2];
            await oc.request(`/session/${sid}/prompt_async`, {
              method: "POST",
              body: {
                agent: "missing-late-http-agent",
                parts: [{ type: "text", text: "Fail at native selection" }],
              },
            });
          }
          entered = true;
          await held.promise;
          // Fetch exposed decoded bytes. A new Response must describe those bytes,
          // not the native wire's gzip representation/length (large cwd crosses it).
          const headers = new Headers(response.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          return profile === "transport-errors-late" &&
              oc.kind === "opencode-v2-server"
            ? Response.json({
              message: "The native execution failed",
              ref: "proxy-late-http",
            }, { status: 500 })
            : new Response(response.status === 204 ? null : bytes, {
              status: response.status,
              headers,
            });
        }
        // Every native event stream (V2 also streams per session), not one path.
        if (
          profile === "transport-stall" && response.body &&
          response.headers.get("content-type")?.includes("text/event-stream")
        ) {
          opened++;
          const upstream = response.body.getReader();
          let gate: Promise<void> | undefined;
          const stall = () => gate = stalled;
          streams.add(stall);
          const headers = new Headers(response.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                const next = await upstream.read();
                // A stalled stream withholds bytes but never closes the socket.
                if (gate) await gate;
                if (next.done) {
                  streams.delete(stall);
                  controller.close();
                } else controller.enqueue(next.value);
              },
              cancel(reason) {
                streams.delete(stall);
                return upstream.cancel(reason);
              },
            }),
            { status: response.status, headers },
          );
        }
        if (profile === "transport-enrichment") {
          if (
            request.method === "GET" &&
            url.pathname.startsWith(`/session/${sessionID}/message/`) &&
            oc.kind === "opencode-v2-server" &&
            historyCheck?.messageID === url.pathname.split("/").at(-1)
          ) {
            if (holding && historyCheck) recordHistoryEdge("a-point-ingress");
            reads++;
            entered = true;
            request.signal.addEventListener("abort", () => {
              if (holding) clockAborts++;
            }, { once: true });
            if (holding) await held.promise;
            if (historyCheck && response.ok && response.body) {
              response = new Response(
                response.body.pipeThrough(
                  new TransformStream<Uint8Array, Uint8Array>({
                    flush() {
                      if (request.signal.aborted) return;
                      returnedAssistantPoints++;
                      recordHistoryEdge("a-point-complete");
                    },
                  }),
                ),
                response,
              );
            }
          }
          if (url.pathname === "/global/event" && response.body) {
            let pending = "";
            const streamDone = v1Enrichment ? new AbortController() : undefined;
            let v1Stream: V1AssistantClockStream | undefined;
            const headers = new Headers(response.headers);
            headers.delete("content-encoding");
            headers.delete("content-length");
            return new Response(
              response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
                new TransformStream<string, string>({
                  start(controller) {
                    if (oc.kind === "opencode-v2-server") {
                      enrichmentStream = controller;
                    } else if (streamDone) {
                      v1Stream = {
                        signal: AbortSignal.any([
                          request.signal,
                          streamDone.signal,
                        ]),
                        enqueue: (wire) => controller.enqueue(wire),
                      };
                    }
                  },
                  flush() {
                    streamDone?.abort();
                  },
                  transform(chunk, controller) {
                    pending += chunk;
                    let end: number;
                    while ((end = pending.indexOf("\n\n")) >= 0) {
                      const frame = pending.slice(0, end);
                      pending = pending.slice(end + 2);
                      const data = frame.split("\n").filter((line) =>
                        line.startsWith("data:")
                      ).map((line) => line.slice(5).trim()).join("\n");
                      if (!data) {
                        controller.enqueue(frame + "\n\n");
                        continue;
                      }
                      const envelope = JSON.parse(data),
                        event = envelope.payload ?? envelope,
                        part = event.properties?.part;
                      if (
                        v1Stream && v1ClockHold?.withholdFrame(
                          event,
                          frame + "\n\n",
                          v1Stream,
                        )
                      ) continue;
                      // V2's keyed user-input hydration is essential source I/O,
                      // not optional assistant-clock enrichment.
                      if (
                        event.type === "session.step.started" &&
                        event.data?.sessionID === sessionID &&
                        typeof event.data.assistantMessageID === "string"
                      ) assistantMessages.add(event.data.assistantMessageID);
                      if (
                        historyCheck &&
                        event.type === "session.execution.started" &&
                        event.data?.sessionID === historyCheck.nextSessionID
                      ) recordHistoryEdge("b-execution-started");
                      if (event.type === "permission.asked") {
                        permissionAcceptedAt = performance.now();
                      }
                      if (
                        event.type === "message.part.updated" &&
                        part?.sessionID === sessionID &&
                        (part.type === "text" || part.type === "reasoning") &&
                        part.time?.end !== undefined
                      ) {
                        delete part.time.end;
                        stripped++;
                        controller.enqueue(
                          `data: ${JSON.stringify(envelope)}\n\n`,
                        );
                      } else controller.enqueue(frame + "\n\n");
                    }
                  },
                }),
              ).pipeThrough(new TextEncoderStream()),
              { status: response.status, headers },
            );
          }
        }
        return response;
      },
    )
    : undefined;
  if (proxy) {
    resources().defer("native transport proxy", () => proxy.shutdown());
  }
  // Put the heartbeat source upstream of the fault, not between the fault
  // and the watchdog. Both native and fixture bytes stop at the same socket.
  const upstream = proxy?.addr.port ?? oc.port;
  const freeze =
    ["transport-freeze", "transport-reconnect", "transport-parked-send"]
        .includes(profile)
      ? new FreezeProxy(upstream)
      : undefined;
  const port = freeze?.port ?? proxy?.addr.port;
  return {
    port,
    url: port === undefined ? oc.url : `http://127.0.0.1:${port}`,
    heartbeatTimeout,
    observe: () => ({
      holding,
      entered,
      reads,
      effects,
      shellReceipt,
      clockAborts,
      stripped,
      assistantMessages: [...assistantMessages],
      returnedAssistantPoints,
      historyOrder,
      permissionAcceptedAt,
      opened,
      stalls,
      ...v1ClockHold?.observe(),
      ...(observePromptPosts ? { promptPosts } : {}),
    }),
    checkAssistantHistory,
    async replayAssistantClock(
      id: string | undefined,
      signal: AbortSignal,
    ): Promise<void> {
      if (!v1Enrichment || !holding || !v1ClockHold || !id) {
        throw new Error("Assistant clock replay requires a V1 enrichment hold");
      }
      await v1ClockHold.replay(id, signal);
    },
    control(action: "hold" | "release" | "freeze" | "thaw", id?: string) {
      if (action === "hold") {
        if (!proxy || holding) {
          throw new Error("Scenario cannot acquire another hold");
        }
        sessionID = id;
        held = Promise.withResolvers<void>();
        holding = true;
        entered = false;
        v1ClockHold = v1Enrichment && id
          ? new V1AssistantClockHold(id)
          : undefined;
      } else if (action === "release") release();
      else if (profile === "transport-stall") {
        // Stall every event stream open now; reconnections are unaffected.
        if (action === "freeze") {
          stalls++;
          const wait = Promise.withResolvers<void>();
          stalled = wait.promise;
          resume = () => {
            stalled = undefined;
            wait.resolve();
          };
          for (const stall of streams) stall();
        } else resume();
      } else {
        if (!freeze) throw new Error("Scenario does not own a freeze proxy");
        if (action === "freeze") freeze.freeze();
        else if (profile === "transport-parked-send") {
          release();
          freeze.retarget(upstream);
        } else freeze.thaw();
      }
    },
    release,
    async stop() {
      await freeze?.stop();
    },
    disconnect() {
      if (profile === "transport-parked-send" && freeze) {
        if (!holding || !entered) throw new Error("Metadata GET was not held");
        // Refuse fresh connections too: a V1 automatic HTTP retry must not race the outage.
        freeze.retarget(undefined);
        return;
      }
      if (profile !== "transport-reconnect" || !freeze) {
        throw new Error("Scenario does not own a controlled disconnect");
      }
      freeze.disconnect();
    },
  };
}
