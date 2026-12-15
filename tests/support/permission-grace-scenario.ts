// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { InboxFeature } from "../../core/features/inbox.ts";
import { start } from "../../main.ts";
import { BrowserV2Native } from "./browser-native.ts";
import { cfg } from "./config.ts";
import type { ControlRequest, Json, TestLease } from "./fixture-control.ts";
import { ManualClock } from "./manual-clock.ts";
import { nativeFixture } from "./native-fixture.ts";
import { useNativeDiscovery } from "./native-testing.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { waitFor } from "./opencode.ts";
import { resources } from "./resources.ts";
import { WsClient } from "./ws-client.ts";

// A fixture assertion of the contract, not a configurable product duration.
import { PERMISSION_GRACE_MS } from "../../core/index/entity-states.ts";

export async function permissionGraceScenario() {
  const { oc, fake } = await nativeFixture({ bash: "ask", read: "ask" });
  fake.strict();
  if (oc instanceof BrowserV2Native) await useNativeDiscovery(oc.native);
  const config = cfg();
  config.auth.type = "none";
  config.server.port = 0;
  config.harness.type = oc.kind;
  config.harness.db = oc.db;
  config.harness.url = oc.url;
  config.state.path = join(oc.root, "permission-grace-state");
  const app = await start(config);
  const clock = new ManualClock();
  resources().defer("permission grace application", async () => {
    await app.stop();
    if (clock.pending) throw new Error("Permission grace clock not retired");
  });
  const inbox = app.connections.sources.find((source) =>
    source instanceof InboxFeature
  );
  // The isolated app has no sessions yet. Replace this instance's injected
  // clock before admitting any work, not the default clock or global timers.
  if (
    !inbox || app.index.snapshotEntries().length ||
    !Reflect.set(inbox.states, "clock", clock)
  ) throw new Error("Expected an empty permission grace owner");

  const port = app.server.addr.port;
  const info = {
    root: oc.root,
    url: `http://127.0.0.1:${port}`,
    nativeUrl: oc.url,
    statePath: config.state.path,
    binary: nativeBinary,
    version: nativeVersion,
    pids: [Deno.pid, oc.process.pid!],
    ports: [...new Set([fake.port, oc.port, oc.nativePort, port])],
  };
  const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
  if (record) await Deno.writeTextFile(record, JSON.stringify(info));
  const client = new WsClient(info.url);
  await client.connect(oc.directory);
  await client.rpc("prefs.set", { key: "theme", value: "otk-dark" });
  const baseline = await client.rpc<Record<string, Json>>("prefs.get", {});
  let lease: TestLease | undefined;
  let session: { id: string; nativeID: string } | undefined;
  let requestID: string | undefined;
  let blocked = false;
  resources().defer(
    "permission grace publication observer",
    inbox.listen((f) => {
      if (f.t === "inbox.patch") {
        blocked ||= f.ops.some((op) =>
          op.op === "entity.upsert" && op.value.kind === "session" &&
          op.value.id === session?.id && op.value.cause === "permission" &&
          op.value.state === "blocked"
        );
      }
    }),
  );
  const inventory = () =>
    session && app.index.getMetadata(session.id)?.activity?.permissions;

  return {
    info,
    async dispatch(frame: ControlRequest): Promise<unknown> {
      const p = frame.params;
      if ("lease" in p && p.lease !== undefined && p.lease !== lease?.lease) {
        throw new Error("Foreign permission grace lease");
      }
      switch (frame.command) {
        case "beginTest":
          if (lease || session) {
            throw new Error("Permission grace is single-use");
          }
          lease = {
            lease: crypto.randomUUID(),
            directory: oc.directory,
            baseline,
          };
          return lease;
        case "endTest":
          fake.releaseAll();
          if (session) {
            await client.rpc("session.abort", { sessionID: session.id });
          }
          await waitFor(() => fake.active, (count) => count === 0, 5000);
          if (fake.pending || fake.unexpected) {
            throw new Error("Unsettled permission grace provider lease");
          }
          lease = undefined;
          return null;
        case "nativeRequest": {
          const { path, method, body, project, target } = frame.params;
          if (!project && !target) {
            if (path === "/session" && method === "POST" && !session) {
              session = await oc.session(path, { method, body });
              return session;
            }
            if (
              session && (
                path === `/session/${session.id}/prompt_async` &&
                  method === "POST" ||
                path === `/session/${session.id}/message` && method === "GET"
              )
            ) return await oc.request(path, { method, body });
          }
          throw new Error("Native request outside permission grace scenario");
        }
        case "queueScript": {
          const { chunks, tool, gate, target } = frame.params;
          if (gate || target) {
            throw new Error("Unsupported permission grace script");
          }
          fake.queue({ chunks, ...(tool ? { tool } : {}) });
          return {};
        }
        case "productRpc":
          return await client.rpc(frame.params.method, frame.params.params);
        case "scenario": {
          const { action, sessionID } = frame.params;
          if (!session || sessionID !== session.nativeID) {
            throw new Error("Foreign permission grace session");
          }
          if (action === "permission-grace-before" && clock.now() === 0) {
            const pending = await waitFor(
              inventory,
              (facts) => !!facts?.fresh && facts.keys.length === 1,
              10_000,
            );
            requestID = pending!.keys[0];
            clock.advanceTo(PERMISSION_GRACE_MS - 1);
          } else if (requestID && clock.now() === PERMISSION_GRACE_MS - 1) {
            if (action === "permission-grace-settled") {
              // The spec already witnessed the exact native removal. Join the
              // index update too; V1's empty inventory need not be fresh.
              await waitFor(
                inventory,
                (facts) => facts?.keys.length === 0,
                10_000,
              );
            } else if (action === "permission-grace-persistent") {
              const facts = inventory();
              if (
                !facts?.fresh || facts.keys.length !== 1 ||
                facts.keys[0] !== requestID
              ) {
                throw new Error("Permission grace request no longer pending");
              }
            } else throw new Error("Unknown permission grace step");
            clock.advanceTo(PERMISSION_GRACE_MS);
          } else if (
            action === "permission-grace-handoff" && requestID &&
            clock.now() === PERMISSION_GRACE_MS
          ) {
            // Keep the reservation live while native removes the first request
            // and admits its replacement. Then run the successor's own grace.
            const successor = await waitFor(
              inventory,
              (facts) =>
                !!facts?.fresh && facts.keys.length === 1 &&
                facts.keys[0] !== requestID,
              10_000,
            );
            requestID = successor!.keys[0];
            clock.advanceTo(2 * PERMISSION_GRACE_MS);
          } else if (
            action === "permission-grace-release" && requestID &&
            clock.now() === 2 * PERMISSION_GRACE_MS
          ) {
            // No successor is expected after Reject. Wait for native settlement
            // before driving the empty dock's scheduled release.
            await waitFor(
              inventory,
              (facts) => facts?.keys.length === 0,
              10_000,
            );
            if (clock.pending) clock.runNext();
          } else throw new Error("Out-of-order permission grace step");
          // Inbox publishes its synchronous clock effects in a microtask.
          await Promise.resolve();
          return { requestID, blocked };
        }
        case "observe":
          return {
            requests: fake.requests,
            frames: client.frames,
            clock: clock.now(),
            inventory: inventory(),
            blocked,
          };
        case "stop":
          return null;
        default:
          throw new Error("Command outside permission grace scenario");
      }
    },
  };
}
