// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../support/resources.ts";
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { join } from "@std/path";
import {
  createIndex,
  createSession,
  RequestFailure,
  SidecarConnection,
} from "@otk/client";
import {
  ascendingID,
  type Preferences,
  type ProgramsFrame,
  type PromptInput,
} from "@otk/protocol";
import {
  CapabilityRegistry,
  type Harness,
  requireCapability,
} from "@otk/harness";
import { InstanceRegistry } from "../../core/instances.ts";
import { coreBackendFixture } from "../support/core-backend.ts";
import { fixture } from "../support/config.ts";
import { waitFor } from "../support/opencode.ts";
import { originFetch } from "../support/request-wire.ts";
import { WsClient } from "../support/ws-client.ts";

declare module "@otk/protocol" {
  interface CapabilityContracts {
    "feature.measure": { read(): Promise<number> };
  }
}

test("a feature-owned capability reaches registry, wire advertisement and client availability without a central name edit", async () => {
  const registry = new CapabilityRegistry();
  registry.register("feature.measure", { read: () => Promise.resolve(42) });
  assertEquals(registry.names(), ["feature.measure"]);
  assertEquals(
    await requireCapability(registry.capabilities, "feature.measure").read(),
    42,
  );
  const app = await coreBackendFixture(await fixture(), registry.capabilities);
  const client = await consumer(app.url);
  try {
    assert(client.connection.supports("feature.measure"));
    assertEquals(client.connection.supports("prompt"), false);
  } finally {
    await client.stop();
    await app.app.stop();
  }
});

async function consumer(url: string) {
  const index = createIndex();
  const session = createSession(
    () => connection,
    (id, sessionID) => index.state.entries[`${id}/${sessionID}`],
  );
  let connected = false;
  let prefs: Preferences | undefined;
  let programs: ProgramsFrame | undefined;
  let socket: WebSocket | undefined;
  const connection = new SidecarConnection(url, {
    status: (state) => connected = state === "connected",
    frame(frame) {
      if (frame.t === "index.snapshot" || frame.t === "index.patch") {
        assert(index.receive("app", frame));
      }
      if (frame.t === "prefs") prefs = frame.prefs;
      if (frame.t === "programs") programs = frame;
      session.receive("app", frame);
    },
  }, {
    fetcher: originFetch(url),
    socket: (address) =>
      socket = Reflect.construct(WebSocket, [address, {
        headers: { Origin: url },
      }]) as WebSocket,
  });
  try {
    connection.view({ selected: "tstv1-core", crumbs: [], rows: [] });
    await connection.connect();
    await waitFor(() => connected && !!prefs, Boolean);
  } catch (error) {
    connection.stop();
    throw error;
  }
  return {
    connection,
    index,
    session,
    prefs: () => prefs,
    programs: () => programs,
    async stop() {
      session.stop();
      const closed = !socket || socket.readyState === WebSocket.CLOSED
        ? Promise.resolve()
        : new Promise<void>((resolve) =>
          socket!.addEventListener("close", () => resolve(), { once: true })
        );
      connection.stop();
      await closed;
    },
  };
}

test("execution policy commits once and publishes to both connections", async () => {
  const fixtureApp = await coreBackendFixture(await fixture());
  const clients: Awaited<ReturnType<typeof consumer>>[] = [];
  try {
    const first = await consumer(fixtureApp.url);
    clients.push(first);
    const second = await consumer(fixtureApp.url);
    clients.push(second);
    const project = await waitFor(
      () =>
        first.programs()?.execution?.find((entry) =>
          entry.scope.kind === "project"
        )?.scope,
      Boolean,
    );
    assert(project);
    const rpc = first.connection.rpc;
    const scope = { kind: "other", id: "other" } as const;
    const { revision } = await rpc.call("execution.set", {
      scope,
      mode: "container",
      template: "legacy",
    });
    const desired = { mode: "container", scope, template: "legacy" } as const;
    for (const client of clients) {
      await waitFor(
        () => client.programs()?.revision,
        (seen) => (seen ?? 0) >= revision,
      );
      assertEquals(
        client.programs()?.execution?.find((entry) =>
          entry.scope.id === project.id
        )?.desired,
        desired,
      );
    }
    const { revision: off } = await second.connection.rpc.call(
      "execution.set",
      { scope: project, mode: "host" },
    );
    for (const client of clients) {
      await waitFor(
        () => client.programs()?.revision,
        (seen) => (seen ?? 0) >= off,
      );
      assertEquals(
        client.programs()?.execution?.find((entry) =>
          entry.scope.id === project.id
        )?.desired,
        { mode: "host", scope: project },
      );
    }
    assertEquals((await rpc.call("execution.get", { scope })).desired, desired);
    const failure = await assertRejects(
      () =>
        rpc.call("execution.set", {
          scope: { kind: "project", id: "not-canonical" },
          mode: "host",
        }),
      RequestFailure,
    );
    assert(failure.failure.diagnosticID);
    assertEquals(first.programs()?.revision, off);
  } finally {
    for (const client of clients) await client.stop();
    await fixtureApp.app.stop();
  }
});

test("application composition with an external core-only backend reaches client state and retains store contributions across restart", async () => {
  const root = await fixture();
  let app = await coreBackendFixture(root);
  let client = await consumer(app.url);
  try {
    assertEquals(client.connection.supports("prompt"), false);
    assertEquals(
      client.index.state.entries["app/tstv1-core"].title,
      "Core-only backend",
    );
    client.session.open({ sidecarId: "app", sessionID: "tstv1-core" });
    await waitFor(() => !client.session.state.loading, Boolean);
    assertEquals(client.session.state.error, undefined);
    assert(
      JSON.stringify(client.session.state.content.messages).includes(
        "Core transcript",
      ),
    );
    await client.connection.rpc.call("prefs.set", {
      key: "timestamps",
      value: true,
    });
    await waitFor(() => client.prefs()?.timestamps === true, Boolean);
    await client.connection.rpc.call("frecency.bump", {
      sessionID: "tstv1-core",
      path: "src/example.ts",
    });
    const rejected = await assertRejects(
      () =>
        client.connection.rpc.call("session.prompt", {
          sessionID: "tstv1-core",
          parts: [],
          mode: "normal",
        }),
      RequestFailure,
    );
    assertEquals(rejected.failure.code, "request.method");
    await client.stop();
    await app.app.stop();
    app = await coreBackendFixture(root);
    client = await consumer(app.url);
    assertEquals(client.prefs()?.timestamps, true);
    assertEquals(
      (await client.connection.rpc.call("prefs.get", {}))
        .timestamps,
      true,
    );
    const entries = await client.connection.rpc.call(
      "frecency.list",
      { sessionID: "tstv1-core" },
    );
    assertEquals(entries.entries.length, 1);
    assertEquals(entries.entries[0].path, join(root, "src/example.ts"));
  } finally {
    await client.stop();
    await app.app.stop();
  }
});

class HydrationOfferPeer extends WsClient {
  override send(value: unknown): void {
    super.send(
      value && typeof value === "object" && "t" in value && value.t === "hello"
        ? { ...value, hydration: 1 }
        : value,
    );
  }
}

function mixedMetadataRoster(backend: Harness): InstanceRegistry {
  const missing = () =>
    Promise.reject(new Error("No sessions in this fixture"));
  const declaring: Harness = {
    core: {
      kind: backend.core.kind,
      version: backend.core.version,
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: missing,
      createSession: missing,
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: missing,
      metadataCoverage: true,
      listSessionMetadata: () =>
        Promise.resolve({ rows: [], coverage: "proven" }),
    },
    capabilities: {},
  };
  const instances = new InstanceRegistry(
    { id: "declaring", kind: "external" },
    declaring,
  );
  instances.add({ id: "undeclared", kind: "external" }, {
    ...backend,
    core: {
      ...backend.core,
      // Implementing the optional method alone is not a declaration.
      listSessionMetadata: () =>
        Promise.resolve({ rows: [], coverage: "unproven" }),
    },
  });
  return instances;
}

for (const mixed of [false, true]) {
  const label = mixed ? "mixed roster" : "core-only backend";
  test(`a hydration offer gets the initial legacy Inbox baseline on a ${label}`, async () => {
    const { url } = await coreBackendFixture(await fixture(), {}, undefined, {
      ...(mixed ? { instances: mixedMetadataRoster } : {}),
    });
    const peer = new HydrationOfferPeer(url);
    await peer.connect();
    const welcome = await peer.wait((frame) => frame.t === "welcome");
    assert(welcome.t === "welcome");
    assertEquals(Object.hasOwn(welcome, "hydration"), false);
    if (mixed) {
      assertEquals(welcome.roster?.default, "declaring");
      assertEquals(welcome.roster?.instances.map(({ id }) => id), [
        "declaring",
        "undeclared",
      ]);
    }
    const ready = await peer.wait((frame) => frame.t === "view.ready");
    const initial = peer.frames.slice(0, peer.frames.indexOf(ready));
    assert(initial.some(({ t }) => t === "inbox.snapshot"));
    assert(initial.some(({ t }) => t === "projects.order"));
    assert(initial.some(({ t }) => t === "programs"));
    assert(!initial.some(({ t }) => t === "hydration.attention"));
  });
}

test("application composition registers only supplied optional capabilities and forwards public RPC inputs to that backend", async () => {
  const root = await fixture();
  const prompts: PromptInput[] = [];
  const searches: [string, string][] = [];
  const app = await coreBackendFixture(root, {
    prompt: {
      prompt(input) {
        prompts.push(input);
        return Promise.resolve();
      },
      abort: () => Promise.resolve(),
    },
    files: {
      findFiles(id, query) {
        searches.push([id, query]);
        return Promise.resolve([{ path: "src/example.ts", directory: false }]);
      },
    },
  });
  const client = await consumer(app.url);
  try {
    assert(client.connection.supports("prompt"));
    assert(client.connection.supports("files"));
    assertEquals(client.connection.supports("shell"), false);
    const input: PromptInput = {
      sessionID: "tstv1-core",
      mode: "normal",
      parts: [{ kind: "text", text: "Caller prompt" }],
    };
    // D116 / 2.225: admission preserves a caller ID or supplies one for exact recovery.
    const identified = { ...input, messageID: ascendingID("msg") };
    await client.connection.rpc.call("session.prompt", identified);
    await client.connection.rpc.call("session.prompt", input);
    assertEquals(prompts.length, 2);
    const admittedID = prompts[1].messageID;
    assert(admittedID);
    assertMatch(admittedID, /^msg_[a-zA-Z0-9]{20,40}$/);
    assertNotEquals(admittedID, identified.messageID);
    assertEquals(JSON.parse(JSON.stringify(prompts)), [
      identified,
      { ...input, messageID: admittedID },
    ]);
    assertEquals(
      await client.connection.rpc.call("find.files", {
        sessionID: "tstv1-core",
        query: "example",
      }),
      [{ path: "src/example.ts", directory: false }],
    );
    assertEquals(searches, [["tstv1-core", "example"]]);
    const rejected = await assertRejects(
      () =>
        client.connection.rpc.call("session.shell", {
          sessionID: "tstv1-core",
          command: "unused",
        }),
      RequestFailure,
    );
    assertEquals(rejected.failure.code, "request.method");
  } finally {
    await client.stop();
    await app.app.stop();
  }
});
