// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  type HydrationCheckResult,
  parseHydrationCheck,
  type ProgramsFrame,
  type ProjectOrderFrame,
  PROTOCOL_VERSION,
  type ServerFrame,
} from "@otk/protocol";
import { OtkDb, Prefs, prefsMigrations, requestsMigrations } from "@otk/store";
import { IndexStore } from "../../../core/index/store.ts";
import { readExecution } from "../../../core/requests/policies.ts";
import { prefsOptions } from "../../../core/features/prefs.ts";
import { Connections, type FrameSource } from "../../../core/ws/connections.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { requestServices } from "../../support/core-request-services.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "test.roster-shaped-result": {
      params: Record<string, never>;
      result: HydrationCheckResult;
    };
  }
}

const roster = { kind: "programsAndProjects" } as const;
const authority = (frame: ServerFrame) =>
  frame.t === "projects.order" || frame.t === "programs";

test("roster authority follows the correlated result for each scoped attachment, including replay", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      metadataCoverage: true,
      // This adapter has no native sessions; roster replies are staged below.
      listSessionMetadata: () =>
        Promise.resolve({ rows: [], coverage: "proven" }),
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("Not requested")),
      createSession: () => Promise.reject(new Error("Not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "test" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  let calls = 0;
  let outcome: "changed" | "unchanged" | "unconfirmed" | "gone" = "changed";
  let failed = false;
  rpc.register("hydration.check", {
    execution: readExecution(() => ({})),
    params: parseHydrationCheck,
    handler: (_ctx, { scopes }) => {
      calls++;
      if (failed) throw new Error("Fixture read failed");
      return {
        results: scopes.map(({ scope }) =>
          scope.kind === "programsAndProjects" && outcome === "changed"
            ? {
              kind: "changed",
              scope,
              page: {
                scope,
                validator: "changed-value",
                asOf: {
                  inbox: { generation: "test", revision: 1 },
                  indexRevision: 0,
                  summary: 0,
                },
                rows: [],
              },
            }
            : {
              kind:
                scope.kind !== "programsAndProjects" || outcome === "changed"
                  ? "unconfirmed"
                  : outcome,
              scope,
            }
        ),
      };
    },
  });
  rpc.register("test.roster-shaped-result", {
    execution: readExecution(() => ({})),
    params: () => undefined,
    handler: () => ({ results: [{ kind: "unconfirmed", scope: roster }] }),
  });
  const requests = await requestServices(rpc, db);
  let order: ProjectOrderFrame = {
    t: "projects.order",
    revision: 1,
    projects: [],
  };
  let programs: ProgramsFrame = {
    t: "programs",
    revision: 1,
    auto: false,
    programs: [],
    members: {},
  };
  const listeners = new Set<(user: string) => void>();
  function listen(listener: (user: string) => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  const scoped: FrameSource = {
    listen: () => () => {},
    initialFrame: () => ({ t: "hydration.attention", sessions: [] }),
  };
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    {
      ...requests,
      projectOrder: {
        get revision() {
          return order.revision;
        },
        frame: () => order,
        listen,
      },
      programs: { frame: () => programs, listen },
      server: { build: "test", instance: "test" },
    },
    [{ ...scoped, openHydration: () => scoped }],
  );

  async function attach(hydration?: 1) {
    const frames: ServerFrame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      send: (data: string) => frames.push(JSON.parse(data)),
      close() {
        socket.onclose?.call(socket, new CloseEvent("close"));
      },
    } as unknown as WebSocket;
    connections.accept(socket);
    async function send(frame: unknown) {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", {
          data: JSON.stringify(frame),
        }),
      );
      await requests.coordinator.idle();
    }
    await send({ t: "hello", protocol: PROTOCOL_VERSION, hydration });
    const welcome = frames[0];
    assert(welcome.t === "welcome");
    assertEquals(welcome.hydration, hydration);
    const window = welcome.requests.window.id;
    const clientID = crypto.randomUUID();
    async function request(method: string, params: unknown) {
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window,
      };
      await send({ t: "request", method, params, ref });
      return ref;
    }
    return { frames, send, request, close: () => socket.close() };
  }
  function check(peer: Awaited<ReturnType<typeof attach>>, validator?: string) {
    return peer.request("hydration.check", {
      scopes: [{ scope: roster, validator }],
    });
  }

  try {
    const legacy = await attach();
    assertEquals(legacy.frames.slice(0, 4).map(({ t }) => t), [
      "welcome",
      "projects.order",
      "programs",
      "harness",
    ]);
    const warm = await attach(1);
    const peers = {
      changed: await attach(1),
      unchanged: warm,
      unconfirmed: await attach(1),
    };
    for (const peer of Object.values(peers)) {
      assert(peer.frames.some(({ t }) => t === "hydration.attention"));
      assertEquals(peer.frames.filter(authority), []);
    }
    await check(legacy);
    assertEquals(legacy.frames.filter(authority), [order, programs]);

    await warm.request("test.roster-shaped-result", {});
    await warm.request("hydration.check", {
      scopes: [{ scope: { kind: "projectTasks", project: "/p" } }],
    });
    failed = true;
    await check(warm);
    failed = false;
    outcome = "gone";
    await check(warm);
    assertEquals(warm.frames.filter(authority), []);

    for (const kind of ["changed", "unchanged", "unconfirmed"] as const) {
      outcome = kind;
      const peer = peers[kind];
      assertEquals(peer.frames.filter(authority), []);
      const ref = await check(
        peer,
        kind === "unchanged" ? "warm-value" : undefined,
      );
      const at = peer.frames.findIndex((frame) =>
        frame.t === "request.result" && frame.ref.id === ref.id
      );
      const result = peer.frames[at];
      assert(result?.t === "request.result" && result.outcome.ok);
      const reply = (result.outcome.result as HydrationCheckResult).results[0];
      assertEquals(reply.kind, kind);
      if (kind === "unchanged") assertEquals(reply, { kind, scope: roster });
      assertEquals(peer.frames.slice(at + 1, at + 3), [order, programs]);
      await check(peer);
      assertEquals(peer.frames.filter(authority), [order, programs]);

      if (kind !== "changed") continue;
      peer.close();
      const resumed = await attach(1);
      assertEquals(resumed.frames.filter(authority), []);
      const before = calls, resume = { ...ref, id: crypto.randomUUID() };
      await resumed.send({
        t: "request.resume",
        items: [{ ref: resume, after: 0 }],
      });
      assertEquals(calls, before);
      const replayAt = resumed.frames.findIndex((frame) =>
        frame.t === "request.result" && frame.ref.id === resume.id
      );
      assert(replayAt >= 0);
      assertEquals(resumed.frames[replayAt], { ...result, ref: resume });
      assertEquals(resumed.frames.slice(replayAt + 1), [order, programs]);
      await resumed.send({
        t: "request.resume",
        items: [{ ref: resume, after: result.seq }],
      });
      assertEquals(resumed.frames.filter(authority), [order, programs]);
    }

    // Owner changes reach legacy and released peers immediately, but coalesce
    // for a pending attachment until its first roster answer.
    const pending = await attach(1);
    for (let advance = 0; advance < 2; advance++) {
      const warmBefore = warm.frames.length;
      const legacyBefore = legacy.frames.length;
      order = { ...order, revision: order.revision + 1 };
      programs = { ...programs, revision: programs.revision + 1 };
      for (const listener of listeners) listener("fixture");
      await Promise.resolve();
      assertEquals(pending.frames.filter(authority), []);
      assertEquals(warm.frames.slice(warmBefore), [order, programs]);
      assertEquals(legacy.frames.slice(legacyBefore), [order, programs]);
    }
    const ref = await check(pending);
    const at = pending.frames.findIndex((frame) =>
      frame.t === "request.result" && frame.ref.id === ref.id
    );
    assert(at >= 0);
    assertEquals(pending.frames.slice(at + 1, at + 3), [order, programs]);
    assertEquals(pending.frames.filter(authority), [order, programs]);
  } finally {
    connections.close();
    await requests.coordinator.stop();
    db.close();
  }
});
