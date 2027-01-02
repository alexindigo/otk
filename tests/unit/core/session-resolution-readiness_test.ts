// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import {
  OperationFailure,
  type RequestEvent,
  type ServerFrame,
  type SessionListPage,
} from "@otk/protocol";
import {
  heldTranscriptsMigrations,
  OtkDb,
  Requests,
  requestsMigrations,
  SessionDirectory,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { startApplication } from "../../../application.ts";
import { register as registerSessions } from "../../../core/features/sessions.ts";
import {
  assertPublicationActive,
  assertSessionAllowed,
  assertSessionClaimed,
  assertSessionOwned,
  OwnershipMap,
  type SessionAdmission,
} from "../../../core/index/ownership.ts";
import {
  isUnavailableListFailure,
  SessionReads,
} from "../../../core/index/session-reads.ts";
import {
  InstanceRegistry,
  resolveSessionOwner,
} from "../../../core/instances.ts";
import {
  parkedResumeEdge,
  RequestCoordinator,
} from "../../../core/requests/coordinator.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import {
  NativeReadinessPending,
  requireInstanceReadable,
  unavailableSessionOwner,
} from "../../../core/requests/harness-failure.ts";
import {
  localWrite,
  metadataReceipt,
  preparedLocalExecution,
  readExecution,
} from "../../../core/requests/policies.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import type { RequestExecution } from "../../../core/requests/types.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";

declare module "@otk/protocol" {
  interface RequestReceipts {
    "test-owner-ready": string;
  }
  interface RpcMethods {
    "test.ownerReadiness": {
      params: Record<string, never>;
      result: string;
    };
  }
}

const sessionID = "tstv1-owned";
const readyReceipt = metadataReceipt(
  "test-owner-ready",
  function readyDirectory(value) {
    if (typeof value !== "string") throw new TypeError("Expected directory");
    return value;
  },
);
function harness(): Harness {
  return {
    core: {
      kind: "fixture",
      version: "1",
      start: (sink) => {
        sink.connection?.("connected");
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: (ids) =>
        Promise.resolve(ids.map((id) => ({ id, directory: "/project" }))),
      getSession: (id) => Promise.resolve(fixturePage(id).session),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
      createSession: () => Promise.resolve(fixturePage(sessionID).session),
    },
    capabilities: {},
  };
}

async function setup() {
  const db = new OtkDb(await fixture(), [
    sessionOwnersMigrations,
    requestsMigrations,
    heldTranscriptsMigrations,
  ], { busyms: 0 });
  const instances = InstanceRegistry.standalone(harness());
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const directory = new SessionDirectory(db);
  const reads = new SessionReads(
    () => ({ core: instances.default.harness.core }),
    instances,
    ownership,
    directory,
  );
  const registry = new RpcRegistry(instances.default.harness, db);
  registry.bindSessions(instances, ownership);
  registry.bindDirectory(directory);
  return {
    db,
    instances,
    ownership,
    reads,
    registry,
    directory,
    async close() {
      for (const instance of instances.values()) await instance.stop();
      await db.close();
    },
  };
}

function unavailable(error: unknown): void {
  assert(error instanceof OperationFailure);
  assertEquals(error.outcome, "rejected");
  assertEquals(error.code, "instance.unavailable");
}

test("owner resolution preserves durable, singleton, absent and retired ownership", async function ownerResolution() {
  const f = await setup();
  try {
    const owner = f.instances.default;
    assertEquals(resolveSessionOwner(f.instances, f.ownership, sessionID), {
      kind: "instance",
      instance: owner,
    });
    f.ownership.scope(owner.publication()).claim(sessionID);
    const sibling = f.instances.add(
      { id: "sibling", kind: "fixture" },
      harness(),
    );
    assertEquals(
      resolveSessionOwner(f.instances, f.ownership, "tstv1-unknown"),
      {
        kind: "unknown",
      },
    );
    f.ownership.scope(sibling.publication()).claim("tstv1-sibling");
    f.instances.remove("sibling");
    assertEquals(
      resolveSessionOwner(f.instances, f.ownership, "tstv1-sibling"),
      {
        kind: "unavailable",
        owner: "sibling",
        instance: undefined,
      },
    );
    await sibling.stop();
    owner.retirePublications();
    assertEquals(resolveSessionOwner(f.instances, f.ownership, sessionID), {
      kind: "unavailable",
      owner: owner.descriptor.id,
      instance: owner,
    });
    unavailable(unavailableSessionOwner("absent", undefined, sessionID));
    const terminal = owner.nativeUnavailable()!;
    assertEquals(
      unavailableSessionOwner(owner.descriptor.id, {
        nativeUnavailable: () => terminal,
      }),
      terminal,
    );
  } finally {
    await f.close();
  }
});

test("read admission parks attaching owners and preserves terminal failure identity", async function readAdmission() {
  const f = await setup();
  try {
    const owner = f.instances.default;
    const pending = assertThrows(
      () => requireInstanceReadable(owner),
      NativeReadinessPending,
    );
    assertEquals(pending.harnessID, owner.descriptor.id);
    assertEquals(pending.outcome, "unavailable");
    assertEquals(pending.code, "instance.unavailable");
    await owner.start({} as HarnessSink);
    owner.connectionState = "connected";
    requireInstanceReadable(owner);
    const failure = new OperationFailure(
      "rejected",
      "instance.start-failed",
      undefined,
    );
    assertEquals(
      assertThrows(() =>
        requireInstanceReadable({
          descriptor: owner.descriptor,
          readable: false,
          nativeUnavailable: () => failure,
        })
      ),
      failure,
    );
    assertEquals(parkedResumeEdge("read", 3, 2), 3);
    assertEquals(parkedResumeEdge("prepared-local", 3, 2), 3);
    assertEquals(parkedResumeEdge("prepared-local", 2, 4), 4);
    assertEquals(parkedResumeEdge("native", 3, 2), 2);
  } finally {
    await f.close();
  }
});

test("publication assertions distinguish retirement, raced retirement and genuine conflicts", function publicationAssertions() {
  for (
    const check of [
      (scope: SessionAdmission) => assertPublicationActive(scope, sessionID),
      (scope: SessionAdmission) => assertSessionOwned(scope, sessionID),
      (scope: SessionAdmission) => assertSessionAllowed(scope, sessionID),
      (scope: SessionAdmission) => assertSessionClaimed(scope, sessionID),
    ]
  ) {
    const scope: SessionAdmission = {
      instanceID: "owner",
      generation: 1,
      active: () => false,
      owns: () => false,
      allows: () => false,
      claim: () => false,
    };
    const error = assertThrows(() => check(scope));
    unavailable(error);
    assert(isUnavailableListFailure(error));
    scope.active = () => true;
    scope.owns = scope.allows = scope.claim = () => true;
    check(scope);
  }
  for (
    const check of [
      assertSessionOwned,
      assertSessionAllowed,
      assertSessionClaimed,
    ]
  ) {
    let active = true;
    const scope: SessionAdmission = {
      instanceID: "owner",
      generation: 1,
      active: () => active,
      owns: () => false,
      allows: () => false,
      claim: () => false,
    };
    const conflict = assertThrows(
      () => check(scope, sessionID),
      ExecutionFailure,
    );
    assertEquals(conflict.failure.code, "session.owner");
    assertEquals(conflict.failure.retry, "none");
    scope.owns = scope.allows = scope.claim = () => {
      active = false;
      return false;
    };
    unavailable(assertThrows(() => check(scope, sessionID)));
  }
});

test("retained lists never manufacture an empty pending page for absent parent owners", async function unavailablePreview() {
  const f = await setup();
  try {
    Object.defineProperty(f.instances.default, "initialInventoryPending", {
      get: () => true,
    });
    const sibling = f.instances.add(
      { id: "sibling", kind: "fixture" },
      harness(),
    );
    f.ownership.scope(sibling.publication()).claim(sessionID);
    f.instances.remove("sibling");
    await sibling.stop();
    f.instances.add({ id: "live", kind: "fixture" }, harness());
    for (const parentID of [sessionID, "tstv1-unknown"]) {
      assertEquals(
        await f.reads.retainedList(
          { directory: "/project", parentID },
          new AbortController().signal,
        ),
        undefined,
      );
    }
  } finally {
    await f.close();
  }
});

test("list keys follow exact readable sources after preview lookup and isolate retired shards", async function exactListScope() {
  const f = await setup();
  try {
    const first = f.instances.default;
    const second = f.instances.add(
      { id: "second", kind: "fixture" },
      harness(),
    );
    await first.start({} as HarnessSink);
    await second.start({} as HarnessSink);
    first.connectionState = "connected";
    second.connectionState = "connecting";
    const acquired = f.reads.list({ directory: "/project" });
    const initial = acquired.key;
    await f.reads.retainedList(
      { directory: "/project" },
      new AbortController().signal,
    );
    second.connectionState = "connected";
    let calls = 0;
    second.harness.core.listSessions = () => {
      calls++;
      second.retirePublications();
      return Promise.resolve({ items: [], older: null, generation: "retired" });
    };
    assertEquals((await acquired.read()).items, []);
    assertEquals(calls, 1);
    assert(acquired.key !== initial);
    const scope = JSON.parse(JSON.parse(acquired.key)[0]);
    assertEquals(scope[1].map((entry: [string, number]) => entry[0]), [
      "second",
      "standalone",
    ]);
    first.retirePublications();
    await assertRejects(
      () => f.reads.listSessions({ directory: "/project" }),
      OperationFailure,
    );
  } finally {
    await f.close();
  }
});

test("a closed readable identity does not let an attaching sibling fail the batch", async function closedReadableIdentity() {
  const f = await setup();
  try {
    const first = f.instances.default;
    const second = f.instances.add(
      { id: "second", kind: "fixture" },
      harness(),
    );
    await first.start({} as HarnessSink);
    first.connectionState = "connected";
    f.ownership.scope(first.publication()).claim(sessionID);
    f.ownership.scope(second.publication()).claim("tstv1-attaching");
    f.directory.missing({ instanceID: first.descriptor.id, sessionID });
    assertEquals(await f.reads.identities([sessionID, "tstv1-attaching"]), []);
    await assertRejects(
      () => f.reads.identities(["tstv1-attaching"]),
      NativeReadinessPending,
    );
    second.harness.core.start = () =>
      Promise.reject(new Error("Fixture startup failed"));
    await assertRejects(() => second.start({} as HarnessSink));
    assertEquals(await f.reads.identities([sessionID, "tstv1-attaching"]), []);
    const failure = await assertRejects(
      () => f.reads.identities(["tstv1-attaching"]),
      OperationFailure,
    );
    assertEquals(failure.code, "instance.start-failed");
  } finally {
    await f.close();
  }
});

test("sessions.list caches a post-preview result only under its actual readable scope", async function cacheReadScope() {
  const f = await setup();
  try {
    const first = f.instances.default;
    const second = f.instances.add(
      { id: "second", kind: "fixture" },
      harness(),
    );
    for (
      const [owner, id] of [[first, sessionID], [
        second,
        "tstv1-second",
      ]] as const
    ) {
      await owner.start({} as HarnessSink);
      owner.connectionState = "connected";
      const session = fixturePage(id).session;
      owner.harness.core.listSessions = () =>
        Promise.resolve({
          items: [{
            ...session,
            directory: "/project",
            timeCreated: 1,
            timeUpdated: 2,
            status: "idle",
            attention: {
              permissions: 0,
              questions: 0,
              childPermissions: 0,
              childQuestions: 0,
            },
          }],
          older: null,
          generation: "fixture",
        });
    }
    second.connectionState = "connecting";
    registerSessions(f.registry, first.harness);
    const reads = f.registry.context.sessionReads;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let preview = true;
    reads.retainedList = async () => {
      if (preview) {
        entered.resolve();
        await release.promise;
      }
      return undefined;
    };
    const signal = new AbortController().signal;
    const execution: RequestExecution = {
      key: { clientID: "client", key: "list", window: "window" },
      signal,
      progress() {},
      beforeEffect: () => Promise.resolve(),
      checkpoint: () => Promise.resolve(),
      local() {
        throw new Error("Unexpected local write");
      },
    };
    const frames: ServerFrame[] = [];
    const runList = () => {
      return f.registry.prepare("sessions.list", { directory: "/project" }).run(
        execution,
        {
          id: "list",
          signal,
          defer() {},
          publish(frame) {
            frames.push(frame);
          },
        },
      );
    };
    const pending = runList();
    await entered.promise;
    second.connectionState = "connected";
    release.resolve();
    assertEquals((await pending as SessionListPage).items.length, 2);
    preview = false;
    second.connectionState = "connecting";
    frames.length = 0;
    assertEquals((await runList() as SessionListPage).items.length, 1);
    const firstChunk = frames.find((frame) => frame.t === "load.chunk");
    assert(
      firstChunk?.t === "load.chunk" && firstChunk.data.kind === "session-list",
    );
    assertEquals(firstChunk.data.items, []);
  } finally {
    await f.close();
  }
});

for (const kind of ["read", "prepared-local"] as const) {
  for (const outcome of ["readable", "terminal", "removed"] as const) {
    test(`${kind} parks until readable or settles an ${outcome} owner`, async function parkedOwner() {
      const f = await setup();
      const owner = f.instances.add(
        { id: "second", kind: "fixture" },
        harness(),
      );
      f.ownership.scope(owner.publication()).claim(sessionID);
      let calls = 0;
      const events: RequestEvent[] = [];
      const registry: RpcRegistry = f.registry;
      registry.register("test.ownerReadiness", {
        params: () => ({}),
        execution: kind === "read"
          ? readExecution(() => ({ sessionID }))
          : preparedLocalExecution(() => ({ sessionID }), readyReceipt),
        handler: async (ctx) => {
          const directory = await ctx.sessionDirectory(sessionID);
          calls++;
          return kind === "read"
            ? directory
            : localWrite(ctx, () => directory, readyReceipt);
        },
      });
      const coordinator = new RequestCoordinator({
        registry: f.registry,
        receipts: new Requests(f.db),
        policy: cfg().requests,
      });
      try {
        await coordinator.start();
        await coordinator.accept("local", {
          t: "request",
          ref: {
            id: crypto.randomUUID(),
            clientID: crypto.randomUUID(),
            key: crypto.randomUUID(),
            window: coordinator.window().id,
          },
          method: "test.ownerReadiness",
          params: {},
        }, {
          send(event) {
            events.push(event);
          },
          lease: {
            id: "socket",
            signal: new AbortController().signal,
            defer() {},
          },
        });
        await coordinator.idle();
        assertEquals(calls, 0);
        assert(
          events.some((event) =>
            event.t === "request.progress" &&
            event.progress.code === "backend-unavailable"
          ),
        );
        if (outcome === "readable") {
          await owner.start({} as HarnessSink);
          owner.connectionState = "connected";
          coordinator.wakeReadable("second", "connected");
        } else {
          if (outcome === "removed") f.instances.remove("second");
          else owner.connectionState = "unavailable";
          coordinator.settleNativeUnavailable("second");
        }
        await coordinator.idle();
        const result = events.at(-1);
        assert(result?.t === "request.result");
        if (outcome === "readable") {
          assertEquals(result.outcome, { ok: true, result: "/project" });
          assertEquals(calls, 1);
        } else {
          assert(!result.outcome.ok);
          assertEquals(result.outcome.error.code, "instance.unavailable");
          assertEquals(result.outcome.error.retry, "new-intent");
        }
      } finally {
        await coordinator.stop();
        await owner.stop();
        await f.close();
      }
    });
  }
}

test("sessions.seen never acknowledges an absent or retired durable owner as missing", async function seenUnavailable() {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  const instances = InstanceRegistry.standalone(harness());
  const app = await startApplication(config, instances, config.state.path);
  try {
    const sibling = instances.add({ id: "second", kind: "fixture" }, harness());
    app.ownership.scope(sibling.publication()).claim(sessionID);
    for (const removed of [false, true]) {
      if (removed) instances.remove("second");
      else sibling.retirePublications();
      const error = await assertRejects(() =>
        app.connections.rpc.dispatch("sessions.seen", {
          sessionID,
          terminal: 1,
        })
      );
      unavailable(error);
    }
    await sibling.stop();
  } finally {
    await app.stop();
  }
});
