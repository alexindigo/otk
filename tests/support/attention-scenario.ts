// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../fixtures/permission-options.ts";
import { knownDerived } from "@otk/protocol";
import { join } from "@std/path";
import type { PermissionRequest } from "@otk/protocol";
import {
  coreBackendFixture,
  publishFixtureRequests,
  requestIDs,
} from "./core-backend.ts";
import { inboxBrowserFixture } from "./inbox-browser.ts";
import { fixture } from "./config.ts";
import { nativeFixture } from "./native-fixture.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { resources } from "./resources.ts";
import { WsClient } from "./ws-client.ts";
import { FreezeProxy } from "./freeze-proxy.ts";
import { serve } from "./http.ts";
import { waitFor } from "./opencode.ts";
import { OtkDb, permissionMigrations, PermissionStore } from "@otk/store";
import { DatabaseSync } from "node:sqlite";
import {
  browserNativeID,
  browserSessionID,
  BrowserV2Native,
} from "./browser-native.ts";
import type {
  ControlRequest,
  Json,
  Profile,
  TestLease,
} from "./fixture-control.ts";

/** The original external-backend scenes, with closed, fixture-owned controls. */
export async function attentionScenario(profile: Profile) {
  if (
    profile === "contract-attention-native" ||
    profile === "contract-attention-restart" ||
    profile === "contract-attention-auto" ||
    profile === "contract-attention-remote"
  ) {
    return await nativeAttention(profile);
  }
  const root = await fixture(), id = "tstv1-core";
  const pending: PermissionRequest[] = Array.from({ length: 100 }, (_, n) => ({
    id: `ask-${n}`,
    sessionID: id,
    kind: "bash",
    title: "bash",
    patterns: [`printf item-${n}`],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    time: 1,
    detail: { kind: "bash", command: `printf item-${n}` },
  }));
  const demand = profile === "contract-attention-demand";
  const f = demand
    ? await coreBackendFixture(root, {
      prompt: {
        prompt: () => Promise.resolve(),
        abort: () => Promise.resolve(),
      },
      permissions: {
        listPermissions: () => Promise.resolve([...pending]),
        replyPermission: ({ requestID }) => {
          const at = pending.findIndex((r) => r.id === requestID);
          if (at < 0) {
            return Promise.reject(new Error("Request is no longer pending"));
          }
          pending.splice(at, 1);
          publish(requestID);
          return Promise.resolve();
        },
      },
    })
    : await inboxBrowserFixture(root);
  function publish(requestID?: string) {
    publishFixtureRequests(f.app, id, { permissions: requestIDs(pending) });
    if (requestID) {
      f.app.connections.content(id, {
        op: "permission.remove",
        sessionID: id,
        requestID,
      });
    }
  }
  if (demand) publish();
  const c = new WsClient(f.url);
  await c.connect();
  resources().defer("attention control client", () => c.close());
  await c.rpc("prefs.set", { key: "theme", value: "otk-dark" });
  await c.rpc("prefs.set", { key: "animationsOff", value: true });
  const entries = "entries" in f ? f.entries : [f.session];
  if (!demand && "add" in f) {
    for (
      const name of [
        "note",
        "running",
        "done",
        "blocked",
        "idle-tab",
        "green-tab",
        "amber-tab",
      ]
    ) {
      f.add({ ...f.entries[0], id: `tstv1-${name}`, title: name });
    }
  }
  const baseline = await c.rpc<Record<string, Json>>("prefs.get", {});
  let lease: TestLease | undefined, revision = 0;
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
  return {
    info,
    async dispatch(frame: ControlRequest): Promise<unknown> {
      if (
        "lease" in frame.params && frame.params.lease !== undefined &&
        frame.params.lease !== lease?.lease
      ) throw new Error("Foreign attention lease");
      switch (frame.command) {
        case "beginTest":
          lease = {
            lease: crypto.randomUUID(),
            directory: entries[0].directory,
            baseline,
          };
          return lease;
        case "endTest":
          lease = undefined;
          return null;
        case "observe":
          return {
            entries,
            pending: pending.length,
            requests: [],
            frames: c.frames,
          };
        case "productRpc":
          return await c.rpc(frame.params.method, frame.params.params);
        case "scenario": {
          const { action, sessionID } = frame.params;
          if (demand) {
            if (action !== "succeed") throw new Error("Unknown demand action");
            f.app.index.upsertMetadata({
              ...f.app.index.get(id)!,
              title: "Current Activity title",
            });
            return null;
          }
          if (!("update" in f)) throw new Error("No inbox scene");
          if (profile === "contract-attention-lights" && !sessionID) {
            f.app.connections.connection(
              action === "hold"
                ? "connecting"
                : action === "freeze"
                ? "reconnecting"
                : "connected",
            );
            return null;
          }
          if (
            profile === "contract-attention-digest" &&
            (action === "fail" || action === "succeed")
          ) {
            const rev = ++revision;
            f.app.index.applyDigest({
              id: "tstv1-note",
              revision: rev,
              summary: {
                state: "ready",
                revision: rev,
                messageCount: 1,
                total: knownDerived(
                  {
                    calls: 1,
                    cost: .75,
                    tokens: {
                      input: 9,
                      output: 1,
                      reasoning: 0,
                      cache: { read: 0, write: 0 },
                    },
                    contextPeak: 9,
                  },
                  "fixture",
                  rev,
                ),
              },
              turns: { upsert: {}, remove: [] },
              deleted: action === "fail" ? { at: 3, how: "provider" } : null,
            });
          } else {
            if (!sessionID || !f.entries.some((e) => e.id === sessionID)) {
              throw new Error("Foreign inbox identity");
            }
            const entry = f.entries.find((e) => e.id === sessionID)!;
            if (action === "hold") f.update(sessionID, { status: "busy" });
            else if (action === "freeze") {
              f.update(sessionID, {
                attention: { ...entry.attention, permissions: 1 },
              });
            } else if (action === "release") {
              f.update(sessionID, {
                status: "idle",
                attention: { ...entry.attention, permissions: 0 },
              });
            } else throw new Error("Unknown inbox action");
          }
          return null;
        }
        case "stop":
          await c.close();
          await f.app.stop();
          return null;
        default:
          throw new Error("Command outside attention scene");
      }
    },
  };
}

/** Real native stack(s), held reply and offline policy use the same original owners. */
async function nativeAttention(profile: Profile) {
  const f = await nativeFixture({ bash: "ask", edit: "ask", read: "ask" });
  const restartProbe = profile === "contract-attention-restart";
  f.fake.strict();
  const frozen = new FreezeProxy(f.oc.port);
  const held = Promise.withResolvers<void>();
  let holding = false, replying = false;
  const permissionPosts: unknown[] = [];
  const answerPosts: unknown[] = [];
  const replyTraffic: {
    method: string;
    path: string;
    body: unknown;
    nativeStatus?: number;
  }[] = [];
  let restartReply: {
    mode: "pending" | "parked" | "committed" | "abort";
    sessionID: string;
    drop: PromiseWithResolvers<void>;
    boundary?: "before-native" | "before-ack";
  } | undefined;
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const restart = restartReply;
      const effect = restartProbe && (request.method === "POST" &&
          /\/(?:permission|question|form)\/[^/]+\/(?:reply|reject)$/.test(
            url.pathname,
          ) ||
        request.method === "DELETE" &&
          /\/session\/[^/]+\/form\/[^/]+$/.test(url.pathname));
      const observed = effect
        ? {
          method: request.method,
          path: url.pathname,
          body: await request.clone().json().catch(() => null),
          nativeStatus: undefined as number | undefined,
        }
        : undefined;
      if (observed) replyTraffic.push(observed);
      if (observed && restart && restart.mode !== "committed") {
        if (restart.mode === "parked") {
          throw new Error("Reply reached the proxy before native readiness");
        }
        restart.boundary = "before-native";
        await restart.drop.promise;
        return new Response(null, { status: 503 });
      }
      if (
        request.method === "POST" &&
        /\/(?:question|form)\/[^/]+\/reply$/.test(url.pathname)
      ) answerPosts.push(await request.clone().json());
      if (
        request.method === "POST" &&
        /\/permission\/[^/]+\/reply$/.test(url.pathname)
      ) {
        permissionPosts.push(await request.clone().json());
        if (holding) {
          replying = true;
          await held.promise;
        }
      }
      url.port = String(frozen.port);
      const response = await fetch(new Request(url, request));
      if (observed) observed.nativeStatus = response.status;
      if (observed && restart) {
        await response.arrayBuffer();
        restart.boundary = "before-ack";
        await restart.drop.promise;
        return new Response(null, { status: 503 });
      }
      return response;
    },
  );
  resources().defer("release attention proxy", () => {
    held.resolve();
    restartReply?.drop.resolve();
    frozen.thaw();
  });
  resources().defer("stop attention proxy", () => proxy.shutdown());
  resources().defer("stop attention freeze proxy", () => frozen.stop());
  const server = await f.sidecar({
    harness: { url: `http://127.0.0.1:${proxy.addr.port}`, db: f.oc.db },
  }, { stableOrigin: restartProbe });
  const remote = profile === "contract-attention-remote"
    ? await nativeFixture()
    : undefined;
  remote?.fake.strict();
  const other = await remote?.sidecar({ server: { origins: [server.url] } });
  let c = new WsClient(server.url);
  await c.connect();
  resources().defer("attention native control", () => c.close());
  await c.rpc("prefs.set", { key: "theme", value: "otk-dark" });
  await c.rpc("prefs.set", { key: "animationsOff", value: true });
  const baseline = await c.rpc<Record<string, Json>>("prefs.get", {});
  function replyReceipts() {
    const db = new DatabaseSync(join(server.statePath, "otk.db"), {
      readOnly: true,
    });
    try {
      return db.prepare(
        "SELECT client_id,intent_key,window_id,scope_instance,scope_session,scope_resource,state,dispatched_at,receipt_kind,receipt_json FROM request_receipts WHERE method IN ('permission.reply','question.reply','question.reject') ORDER BY rowid",
      ).all();
    } finally {
      db.close();
    }
  }
  let lease: TestLease | undefined;
  const info = {
    root: f.oc.root,
    url: server.url,
    nativeUrl: f.oc.url,
    binary: nativeBinary,
    version: nativeVersion,
    pids: [
      Deno.pid,
      f.oc.process.pid!,
      server.process.pid!,
      ...(remote ? [remote.oc.process.pid!, other!.process.pid!] : []),
    ],
    ports: [
      f.fake.port,
      f.oc.port,
      f.oc.nativePort,
      server.port,
      ...(server.nativePort === server.port ? [] : [server.nativePort]),
      frozen.port,
      proxy.addr.port,
      ...(remote
        ? [remote.fake.port, remote.oc.port, remote.oc.nativePort, other!.port]
        : []),
    ],
  };
  const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
  if (record) await Deno.writeTextFile(record, JSON.stringify(info));
  const files = async (directory: string) => {
    const values: Record<string, string | null> = {};
    for (
      const name of [
        "README.md",
        "quiet-auto.txt",
        "other-auto.txt",
        "browser-auto.txt",
        "guarded-auto.txt",
        "manual-ui.txt",
        "permission-details.txt",
        "notification-result.txt",
        ...(restartProbe ? ["reply-restart-effect.txt"] : []),
      ]
    ) {
      values[name] = await Deno.readTextFile(join(directory, name)).catch(
        (e) => {
          if (e instanceof Deno.errors.NotFound) return null;
          throw e;
        },
      );
    }
    return values;
  };
  return {
    info,
    async dispatch(frame: ControlRequest): Promise<unknown> {
      if (
        "lease" in frame.params && frame.params.lease !== undefined &&
        frame.params.lease !== lease?.lease
      ) throw new Error("Foreign native attention lease");
      switch (frame.command) {
        case "beginTest":
          lease = {
            lease: crypto.randomUUID(),
            directory: f.oc.directory,
            baseline,
          };
          return lease;
        case "endTest":
          restartReply?.drop.resolve();
          held.resolve();
          frozen.thaw();
          for (const owner of [f, ...(remote ? [remote] : [])]) {
            owner.fake.releaseAll();
            await waitFor(
              () => owner.fake.active + owner.fake.pending,
              (n) => n === 0,
            );
            if (owner.fake.pending || owner.fake.unexpected) {
              throw new Error("Unsettled attention provider lease");
            }
          }
          lease = undefined;
          return null;
        case "nativeRequest": {
          const p = frame.params, owner = p.target === "remote" ? remote : f;
          if (!owner) throw new Error("No remote owner");
          if (p.path.endsWith("/children")) {
            return await owner.oc.sessionList(p.path);
          }
          return p.path === "/session" && p.method === "POST"
            ? await owner.oc.session(p.path, { method: "POST", body: p.body })
            : await owner.oc.request(p.path, {
              method: p.method,
              body: p.body,
            });
        }
        case "queueScript": {
          const p = frame.params, owner = p.target === "remote" ? remote : f;
          if (!owner || p.gate) {
            throw new Error("Unsupported provider target/gate");
          }
          owner.fake.queue({
            chunks: p.chunks,
            ...(p.tool ? { tool: p.tool } : {}),
          });
          return {};
        }
        case "productRpc":
          return await c.rpc(frame.params.method, frame.params.params);
        case "observe":
          return {
            requests: f.fake.requests,
            frames: c.frames,
            permissionPosts,
            answerPosts,
            ...(restartProbe && {
              replyTraffic,
              replyBoundary: restartReply?.boundary,
              replyReceipts: replyReceipts(),
            }),
            replying,
            files: await files(f.oc.directory),
            remoteFiles: remote ? await files(remote.oc.directory) : null,
            remoteUrl: other?.url,
            remoteDirectory: remote?.oc.directory,
          };
        case "scenario":
          if (
            restartProbe && frame.params.action === "hold" &&
            frame.params.sessionID &&
            frame.params.target?.startsWith("reply-restart-")
          ) {
            const target = frame.params.target;
            restartReply = {
              mode: target === "reply-restart-committed"
                ? "committed"
                : target === "reply-restart-abort"
                ? "abort"
                : target === "reply-restart-parked"
                ? "parked"
                : "pending",
              sessionID: browserSessionID(frame.params.sessionID),
              drop: Promise.withResolvers<void>(),
            };
            if (
              restartReply.mode === "abort" && f.oc instanceof BrowserV2Native
            ) {
              await f.oc.native.api.session.form.create({
                sessionID: frame.params.sessionID,
                title: "Source-less native question",
                metadata: { kind: "question" },
                fields: [{
                  key: "q0",
                  type: "string",
                  title: "Keep this answer?",
                  custom: true,
                  options: [{ label: "Yes", value: "yes" }],
                }],
              });
            }
          } else if (frame.params.action === "hold") holding = true;
          else if (frame.params.action === "release") {
            holding = false;
            held.resolve();
          } else if (frame.params.action === "freeze") frozen.freeze();
          else if (frame.params.action === "disconnect") {
            frozen.freeze();
            frozen.disconnect();
          } else if (frame.params.action === "thaw") frozen.thaw();
          else if (frame.params.action === "fail" && frame.params.sessionID) {
            const session = browserSessionID(frame.params.sessionID);
            await c.rpc("permission.activity", { sessionID: session });
            const db = new OtkDb(server.statePath, [
              permissionMigrations,
            ], { busyms: 5000 });
            try {
              const records = new PermissionStore(db);
              for (
                const [id, error] of [[
                  "failed-display-fixture",
                  "Stored failure fixture",
                ], ["unconfirmed-display-fixture", undefined]] as const
              ) {
                const request: PermissionRequest = {
                  id,
                  sessionID: session,
                  kind: "bash",
                  title: "bash",
                  patterns: [`printf ${id}`],
                  alwaysPatterns: [],
                  options: standardPermissionOptions,
                  time: Date.now(),
                  detail: { kind: "bash", command: `printf ${id}` },
                };
                const record = records.start({
                  session,
                  requestID: id,
                  request: JSON.stringify(request),
                  reply: "once",
                  source: "auto",
                  owner: session,
                });
                if (error) {
                  records.finish(record, {
                    outcome: "failed",
                    error,
                    failure: JSON.stringify({
                      code: "native.rejected",
                      retry: "new-intent",
                      diagnosticID: "permission-refusal-fixture",
                      facts: {
                        action: "permission.reply",
                        actionLabel: "Automatic permission reply",
                        target: { sessionID: session },
                        reason: "Native policy refused the permission reply.",
                        recovery: "Review this request before trying again.",
                      },
                    }),
                  });
                }
              }
            } finally {
              db.close();
            }
          } else throw new Error("Unknown native attention action");
          return null;
        case "restart": {
          const cut = restartReply;
          if (
            frame.params.target !== "sidecar" || !cut ||
            !cut.boundary && cut.mode !== "parked"
          ) throw new Error("Expected a held reply at the restart boundary");
          await c.close();
          await server.restart(async () => {
            restartReply = undefined;
            cut.drop.resolve();
            if (cut.mode === "parked" && f.oc instanceof BrowserV2Native) {
              frozen.thaw();
            }
            if (cut.mode === "abort") {
              const [receipt] = replyReceipts();
              const { identity } = JSON.parse(
                String(receipt.receipt_json),
              ) as import("@otk/protocol").PendingReplyCustody;
              if (!(f.oc instanceof BrowserV2Native)) {
                await f.oc.request(`/session/${cut.sessionID}/abort`, {
                  method: "POST",
                });
              }
              const pending = () => f.oc.request<{ id: string }[]>("/question");
              if (
                (await pending()).some(({ id }) => id === identity.requestID)
              ) {
                await f.oc.request(`/question/${identity.requestID}/reject`, {
                  method: "POST",
                });
              }
              await waitFor(
                pending,
                (rows) => !rows.some(({ id }) => id === identity.requestID),
              );
              if (!(f.oc instanceof BrowserV2Native)) {
                // V1's abort leaves the pending question alive; rejecting it
                // retires it. Use native transcript deletion to make the exact
                // result unavailable, without touching the session or OTK DB.
                if (!identity.tool) {
                  throw new Error("Missing native V1 tool correlation");
                }
                const path = `/session/${
                  browserNativeID(cut.sessionID)
                }/message/${identity.tool.messageID}`;
                await f.oc.request(path, { method: "DELETE" });
              }
            }
          });
          c = new WsClient(server.url);
          await c.connect();
          return null;
        }
        case "stop":
          restartReply?.drop.resolve();
          held.resolve();
          frozen.thaw();
          await c.close();
          // The enclosing scope owns dependency order: sidecars, relays, then
          // native services. An early native stop leaves live relays reconnecting
          // to a retired upstream during controller teardown.
          return null;
        default:
          throw new Error("Command outside native attention scene");
      }
    },
  };
}
