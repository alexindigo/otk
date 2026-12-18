// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  HarnessRoster,
  IndexEntry,
  ServerFrame,
  SessionStructure,
} from "@otk/protocol";
import { createIndex } from "../index.ts";
import { createState } from "../state.ts";
import {
  cachedCapabilityDeclared,
  createMemoryCacheStorage,
  LocalCache,
} from "../local-cache.ts";
import {
  createServerResources,
  snapshotServerCapabilities,
} from "../server-resources.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";
import type { SidecarConnection } from "../connection.ts";
import { RequestLifetimes } from "../request-lifetime.ts";
import { canAdmitToPromptLedger } from "../primary-action.ts";
import {
  executionIndicator,
  resolveExecutionOwnerStatus,
} from "../execution-owner.ts";
import {
  createSessionActions,
  shouldHoldOfflineSend,
} from "../session-actions.ts";
import { createPromptRecords } from "../prompt-record.ts";
import { createCurrentClient } from "../current.ts";
import { emptyDraft } from "../drafts.ts";
import type { ClientSession } from "../session.ts";
import type { ProgramsReplica } from "../programs.ts";

function fakePrincipalStore() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

Deno.test("2.320 canAdmitToPromptLedger admits normal prompts offline and gates non-normal/non-ledger sends", () => {
  assertEquals(canAdmitToPromptLedger({ connected: true }), true);
  assertEquals(
    canAdmitToPromptLedger({
      connected: true,
      normal: false,
      ledgerAdmittable: false,
    }),
    true,
  );
  assertEquals(canAdmitToPromptLedger({ connected: false }), true);
  assertEquals(
    canAdmitToPromptLedger({
      connected: false,
      normal: true,
      ledgerAdmittable: true,
    }),
    true,
  );
  assertEquals(
    canAdmitToPromptLedger({ connected: false, normal: false }),
    false,
  );
  assertEquals(
    canAdmitToPromptLedger({ connected: false, ledgerAdmittable: false }),
    false,
  );
});

Deno.test("2.320 resolveExecutionOwnerStatus reports stopped only on positive evidence, never as missing-state fallback", () => {
  assertEquals(
    resolveExecutionOwnerStatus("host-custom", "stopped", "stopped"),
    undefined,
  );
  assertEquals(
    resolveExecutionOwnerStatus("container-default", undefined, undefined),
    undefined,
  );
  assertEquals(
    resolveExecutionOwnerStatus("container-default", "restarting", undefined),
    "reconnecting",
  );
  assertEquals(
    resolveExecutionOwnerStatus("container-default", "stopped", "running"),
    "stopped",
  );
  assertEquals(
    resolveExecutionOwnerStatus("container-default", undefined, "stopped"),
    "stopped",
  );

  const server: SidecarState = {
    id: "local",
    baseUrl: "",
    label: "Local",
    status: "reconnecting",
    harness: "reconnecting",
    capabilities: ["prompt"],
    roster: {
      default: "host",
      instances: [
        {
          id: "host",
          kind: "host",
          version: "2.2.6",
          label: "Host",
          status: "reconnecting",
          capabilities: ["prompt"],
        },
        {
          id: "p-gen1",
          kind: "container",
          version: "2.2.6",
          label: "Workspace",
          status: "reconnecting",
          capabilities: ["prompt"],
        },
      ],
    },
  };
  const programs = {
    effective: () => undefined,
    profile: () => undefined,
  } as unknown as ProgramsReplica;
  const indicator = executionIndicator(server, programs, {
    owner: "p-gen1",
    ownerKind: "container-default",
  });
  assertEquals(indicator?.instance, "p-gen1");
  assertEquals(indicator?.status, undefined);
});

Deno.test("2.320 cachedCapabilityDeclared and snapshotServerCapabilities retain singleton and multi-instance capabilities", () => {
  const roster: HarnessRoster = {
    default: "host",
    instances: [
      {
        id: "host",
        kind: "host",
        version: "2.2.6",
        label: "Host",
        status: "connecting",
        capabilities: ["prompt", "commands"],
      },
      {
        id: "ctr-1",
        kind: "container",
        version: "2.2.6",
        label: "Container",
        status: "connecting",
        capabilities: ["prompt"],
      },
    ],
  };
  const snap = snapshotServerCapabilities({
    capabilities: ["prompt", "commands"],
    roster,
  });
  assertEquals(cachedCapabilityDeclared(snap, "prompt", "s1", "ctr-1"), true);
  assertEquals(
    cachedCapabilityDeclared(snap, "commands", "s1", "ctr-1"),
    false,
  );
  assertEquals(
    cachedCapabilityDeclared(snap, "prompt", "s1", undefined),
    false,
  );
  assertEquals(cachedCapabilityDeclared(snap, "prompt"), true);
  assertEquals(cachedCapabilityDeclared(undefined, "prompt"), false);
});

Deno.test("2.320 ServerResources retains capabilities and multi-instance session owner across LocalCache reload and reconnect, and clears on principal switch", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const cache = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  cache.setPrincipal("alice");
  await cache.saveRoster({
    projects: [{
      directory: "/alpha",
      added: true,
      inactive: false,
      lastVisit: 1,
    }],
    summaries: {},
    serverCapabilities: {
      capabilities: ["prompt"],
      defaultInstance: "host",
      instances: {
        host: ["prompt"],
        "ctr-1": ["prompt"],
      },
    },
  });
  const row: SessionStructure = {
    id: "tstv1-ses_cached",
    directory: "/alpha",
    title: "Cached",
    timeCreated: 10,
  };
  await cache.saveProject({
    directory: "/alpha",
    tasks: [],
    recentSessions: [row],
    sessionOwners: { "tstv1-ses_cached": "ctr-1" },
    taskVersion: 1,
    tasksPageSize: 20,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 10,
    sessionCount: 1,
    scopesKey: "/alpha",
    recentLimit: 20,
  });
  cache.close();

  const store = createState({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "connecting",
      harness: "connecting",
      capabilities: [],
    } as SidecarState],
  });
  const conn = {
    base: new URL("http://127.0.0.1:1502/"),
    principal: undefined,
    viewEpoch: 1,
    hydrationSettings: {
      enabled: false,
      maxProjects: 0,
      maxTasks: 0,
      maxTaskSessions: 0,
      maxRecentSessions: 0,
      concurrency: 1,
      delayMs: 0,
    },
    attention: new RequestLifetimes(),
    requests: { clientID: "c-1" },
    rpc: {
      call: () => new Promise(() => {}),
      intent: () => ({ clientID: "c-1", key: "k-1" }),
      ownsFailure: () => false,
    },
    view() {},
    send() {},
  } as unknown as SidecarConnection;

  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const resources = createServerResources({
    index: createIndex(),
    localCacheOptions: () => ({ storage, principalStore, now: () => 200 }),
    sidecars: (onFrame) => {
      receive = onFrame;
      return {
        state: store.state,
        subscribe: store.subscribe,
        connection: () => conn,
        start() {},
        stop() {},
        add: () => Promise.resolve("local"),
        remove() {},
      } as unknown as ClientSidecars;
    },
  });

  try {
    await flush();
    // Before welcome arrives, cached capabilities + cached multi-instance owner admit prompt!
    assertEquals(
      resources.declares("local", "prompt", "tstv1-ses_cached"),
      true,
    );
    assertEquals(resources.declares("local", "prompt", "tstv1-unknown"), false);

    // Live welcome with connecting multi-instance roster (before index.snapshot)
    // still resolves the session's cached owner so supports("prompt") stays true.
    store.update((draft) => {
      draft.list[0].roster = {
        default: "host",
        instances: [
          {
            id: "host",
            kind: "host",
            version: "2.2.6",
            label: "Host",
            status: "connecting",
            capabilities: ["prompt"],
          },
          {
            id: "ctr-1",
            kind: "container",
            version: "2.2.6",
            label: "Ctr",
            status: "connecting",
            capabilities: ["prompt"],
          },
        ],
      };
      draft.list[0].capabilities = ["prompt"];
    });
    receive("local", {
      t: "welcome",
      protocol: 1,
      identity: { build: "b1", instance: "i1" },
      requests: {
        principal: "alice",
        window: { id: "w1", timeoutMs: 30_000 },
      },
      roster: store.state.list[0].roster,
    } as unknown as ServerFrame);
    assertEquals(
      resources.declares("local", "prompt", "tstv1-ses_cached"),
      true,
    );

    // Live index.snapshot records owner for subsequent reconnects.
    const liveEntry: IndexEntry = {
      id: "tstv1-ses_live",
      directory: "/alpha",
      title: "Live",
      owner: "ctr-1",
      time: { created: 1, updated: 2 },
      digest: { version: 1, turns: 0, state: "pending" },
    } as unknown as IndexEntry;
    receive("local", {
      t: "index.snapshot",
      epoch: 1,
      rev: 0,
      entries: [liveEntry],
    });
    assertEquals(resources.declares("local", "prompt", "tstv1-ses_live"), true);

    // Principal switch clears cached capabilities and known owners immediately.
    receive("local", {
      t: "welcome",
      protocol: 1,
      identity: { build: "b1", instance: "i2" },
      requests: {
        principal: "bob",
        window: { id: "w2", timeoutMs: 30_000 },
      },
      roster: store.state.list[0].roster,
    } as unknown as ServerFrame);
    // Still in index until next snapshot, so wipe index too to prove knownSessionOwners cleared.
    receive("local", { t: "index.snapshot", epoch: 1, rev: 1, entries: [] });
    assertEquals(
      resources.declares("local", "prompt", "tstv1-ses_cached"),
      false,
    );
    assertEquals(
      resources.declares("local", "prompt", "tstv1-ses_live"),
      false,
    );
  } finally {
    resources.stop();
  }
});

Deno.test("2.320 shouldHoldOfflineSend and SessionActions hold normal prompts offline and pump once on reconnect", async () => {
  const samplePrompt = {
    sessionID: "tstv1-ses_1",
    messageID: "msg_12345678901234567890",
    mode: "normal" as const,
    delivery: "queue" as const,
    parts: [{ kind: "text" as const, text: "Offline hello" }],
  };
  assertEquals(shouldHoldOfflineSend(samplePrompt, false, false), true);
  assertEquals(shouldHoldOfflineSend(samplePrompt, true, false), false);
  assertEquals(shouldHoldOfflineSend(samplePrompt, false, true), false);
  assertEquals(
    shouldHoldOfflineSend(
      {
        kind: "shell",
        sessionID: "tstv1-ses_1",
        messageID: "msg_12345678901234567890",
        command: "ls",
      },
      false,
      false,
    ),
    false,
  );

  const store = createState({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "reconnecting",
      harness: "reconnecting",
      capabilities: ["prompt"],
      connectionVersion: 1,
    } as SidecarState],
  });
  const enqueued: unknown[] = [];
  const conn = {
    base: new URL("http://127.0.0.1:1502/"),
    viewEpoch: 1,
    attention: new RequestLifetimes(),
    requests: { clientID: "c-1", operations: () => [] },
    rpc: {
      intent: () => ({ clientID: "c-1", key: `k-${enqueued.length + 1}` }),
      call: (method: string, params: unknown) => {
        if (method === "session.outbox.enqueue") {
          enqueued.push(params);
          const p = params as { messageID: string };
          return Promise.resolve({
            messageID: p.messageID,
            state: { phase: "admitted" },
          });
        }
        return Promise.resolve(undefined);
      },
      ownsFailure: () => false,
    },
    view() {},
    send() {},
  } as unknown as SidecarConnection;
  const resources = createServerResources({
    index: createIndex(),
    localCacheOptions: () => ({
      storage: createMemoryCacheStorage(),
      principalStore: fakePrincipalStore(),
    }),
    sidecars: () => ({
      state: store.state,
      subscribe: store.subscribe,
      connection: () => conn,
      start() {},
      stop() {},
      add: () => Promise.resolve("local"),
      remove() {},
    } as unknown as ClientSidecars),
  });
  const prompts = createPromptRecords({ save() {}, publish() {} });
  const target = { sidecarId: "local", sessionID: "tstv1-ses_1" };
  const session = {
    state: { selection: target, info: undefined },
    transcript: undefined,
  } as unknown as ClientSession;
  const actions = createSessionActions({
    resources,
    session,
    current: createCurrentClient(
      () => session.state.selection,
      (id) => resources.sidecars.connection(id),
    ),
    prompts,
  });

  try {
    const draft = { ...emptyDraft(), input: "Held offline" };
    const outcome = await actions.prompt(
      [{ kind: "text", text: "Held offline" }],
      {},
      { draft },
      "queue",
      target,
    );
    assertEquals(outcome.kind, "accepted");
    const messageID = outcome.kind === "accepted" ? outcome.messageID : "";
    assertEquals(enqueued.length, 0, "must not hit wire while WS is offline");
    assertEquals(prompts.pending().map((row) => row.messageID), [messageID]);

    // Reconnect: pump delivers the exact sealed record once.
    store.update((d) => {
      d.list[0].status = "connected";
      d.list[0].connectionVersion = 2;
    });
    await flush();
    assertEquals(enqueued.length, 1);
    assertEquals((enqueued[0] as { messageID: string }).messageID, messageID);
    assertEquals(prompts.pending(), []);
  } finally {
    actions.dispose();
    resources.stop();
  }
});
