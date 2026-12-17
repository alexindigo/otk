// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type CatalogPublication,
  type ClientFrame,
  createCatalogCodecs,
  type DirectoryCatalog,
  type IndexEntry,
  type Message,
  type ServerFrame,
  supersededTranscript,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import { createSession, sessionCatalogLeaseKey } from "../session.ts";
import {
  createComposerSelection,
  resolveActiveDirectoryCatalog,
} from "../composer-selection.ts";
import {
  catalogDemandWaitSettled,
  createDirectoryCatalogs,
  shouldReuseCatalogDemand,
} from "../directory-catalogs.ts";
import {
  createServerCatalogs,
  harnessReconnectCatalogTargets,
} from "../server-catalogs.ts";
import { createTranscripts } from "../transcripts.ts";
import { decideSupersededReadResolution } from "../transcript.ts";
import { createState } from "../state.ts";
import { createIndex, emptyDraft } from "../mod.ts";
import {
  connectRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

const flush = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};

function makeCatalog(
  directory: string,
  instance: string,
  generation: string,
  state: "digesting" | "ready" = "digesting",
  revision = 0,
): CatalogPublication {
  return {
    directory,
    instance,
    generation,
    revision,
    paths: { style: "posix", separator: "/" },
    values: {
      models: state === "ready"
        ? {
          state: "ready",
          revision,
          value: {
            providers: [{
              id: `prov-${instance}`,
              name: `Provider ${instance}`,
              models: [{
                id: `model-${instance}`,
                name: `Model ${instance}`,
                variants: [],
                status: "active",
                free: false,
              }],
            }],
            defaultState: "unknown",
          },
        }
        : { state: "digesting", revision },
      agents: state === "ready"
        ? {
          state: "ready",
          revision,
          value: [{
            id: `agent-${instance}`,
            name: `Agent ${instance}`,
            primary: true,
            mention: true,
          }],
        }
        : { state: "digesting", revision },
    },
  };
}

Deno.test("cold reload updates the mounted composer pill and picker after index.snapshot binds its lease", async () => {
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = () => {};
  connection.subscribe = () => {};
  connectRequests(connection.rpc);

  const index = createIndex();
  const entry: IndexEntry = {
    id: "restored",
    directory: "/project",
    owner: "instance",
    title: "Restored session",
    projectID: "project",
    archived: false,
    status: "idle",
    digest: { state: "digesting", revision: 0, turns: {} },
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const publication = Promise.withResolvers<DirectoryCatalog>();
  const directories = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    supportsChoice: () => true,
    watch: () => ({ result: publication.promise, release() {} }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
  });
  const session = createSession(
    () => connection,
    (server, id) => index.get(server, id),
    createState,
    undefined,
    true,
    undefined,
    (_target, directory) => ({
      directory: directories.acquire(directory),
      frecency: {
        entries: [],
        scores: new Map(),
        revision: 0,
        subscribe: () => () => {},
        ready: () => Promise.resolve(),
        release() {},
      },
    }),
  );
  session.open({ sidecarId: "local", sessionID: entry.id });
  const composer = createComposerSelection({
    directoryCatalog: session.directoryCatalog,
    activeDirectoryCatalog: () => session.directoryCatalog,
    connection: () => ({ key: 1, connected: true, agents: true, models: true }),
    load: {
      agents: () => new Promise(() => {}),
      models: () => new Promise(() => {}),
    },
    draft: emptyDraft,
    change: emptyDraft,
    context: () => ({
      model: { provider: "prov-instance", model: "model-instance" },
    }),
    prefs: {
      get: () => ({ "models.favourite": [], "models.recent": [] }),
      set: () => Promise.resolve(),
    },
  });
  const visible = () => ({
    pill: composer.selection().model.name,
    picker: composer.modelPicker().tag,
    phase: composer.state.models.tag,
  });
  let observed = visible();
  const stop = composer.subscribe(() => observed = visible());
  try {
    assertEquals(session.directoryCatalog, undefined);
    composer.openPicker("model", "pointer");
    assertEquals(observed, {
      pill: "model-instance",
      picker: "status",
      phase: "first-loading",
    });

    const snapshot = {
      t: "index.snapshot",
      rev: 1,
      entries: [entry],
    } satisfies ServerFrame;
    index.receive("local", snapshot);
    session.receive("local", snapshot);
    assert(session.directoryCatalog);
    composer.connect();

    publication.resolve(
      makeCatalog(entry.directory, "instance", "generation", "ready", 1),
    );
    await flush();
    assertEquals(observed, {
      pill: "Model instance",
      picker: "choices",
      phase: "ready",
    });
    assertEquals(composer.state.picker, { kind: "model", reason: "pointer" });
  } finally {
    stop();
    composer.dispose();
    session.stop();
    directories.stop();
    connection.rpc.close();
  }
});

Deno.test("Item #2a: session rebinds directory catalog lease when owner switches on the same directory", async () => {
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = () => {};
  connection.subscribe = () => {};
  connectRequests(connection.rpc);

  let currentEntry: IndexEntry = {
    id: "tstv1-same-dir",
    directory: "/shared",
    owner: "inst-a",
    title: "Session",
    projectID: "proj-1",
    archived: false,
    status: "idle",
    digest: {
      state: "ready",
      revision: 1,
      stale: false,
      refreshing: false,
      turns: {},
    },
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const acquired: string[] = [];
  const released: string[] = [];
  let rev = 1;

  const makeOwner = (inst: string) =>
    createDirectoryCatalogs({
      codecs: createCatalogCodecs(),
      watch: (directory) => ({
        result: Promise.resolve(
          makeCatalog(directory, inst, `g-${inst}`, "ready", 1),
        ),
        release: () => released.push(inst),
      }),
      demand: () => Promise.resolve(),
      refresh: () => Promise.resolve(),
    });
  const owners = new Map([["inst-a", makeOwner("inst-a")], [
    "inst-b",
    makeOwner("inst-b"),
  ]]);

  const session = createSession(
    () => connection,
    () => currentEntry,
    createState,
    undefined,
    false,
    () => ({
      revision: rev,
      structural: false,
      ids: [currentEntry.id],
      metadata: [],
    }),
    (_target, directory) => {
      const inst = currentEntry.owner ?? "host";
      acquired.push(`${inst}:${directory}`);
      const dirLease = owners.get(inst)!.acquire(directory);
      return {
        directory: dirLease,
        frecency: {
          state: { entries: [] },
          subscribe: () => () => {},
          release() {},
        } as never,
      };
    },
  );

  try {
    session.open({ sidecarId: "local", sessionID: currentEntry.id });
    await flush();
    assertEquals(acquired, ["inst-a:/shared"]);

    // Non-structural index.patch switches owner on the SAME directory.
    currentEntry = { ...currentEntry, owner: "inst-b" };
    rev = 2;
    session.receive("local", { t: "index.patch", rev: 2, ops: [] });
    await flush();

    assertEquals(acquired, ["inst-a:/shared", "inst-b:/shared"]);
    assertEquals(released, ["inst-a"]);
  } finally {
    session.stop();
    for (const o of owners.values()) o.stop();
    connection.rpc.close();
  }
});

Deno.test("Item #2b: composer openModels/openAgents/refresh route through activeDirectoryCatalog instead of stale construction lease", async () => {
  const demands: string[] = [];
  const refreshes: string[] = [];
  const makeLeaseOwner = (inst: string) => {
    const owner = createDirectoryCatalogs({
      codecs: createCatalogCodecs(),
      watch: (directory) => ({
        result: Promise.resolve(
          makeCatalog(directory, inst, `g-${inst}`, "digesting", 0),
        ),
        release() {},
      }),
      demand: (_directory, kinds) => {
        demands.push(`${inst}:${kinds.join(",")}`);
        return Promise.resolve();
      },
      refresh: (directory, kinds) => {
        refreshes.push(`${inst}:${(kinds ?? []).join(",")}`);
        for (const kind of kinds ?? []) {
          if (kind === "models") {
            owner.receive({
              t: "catalog.chunk",
              directory,
              instance: inst,
              generation: `g-${inst}`,
              revision: 1,
              transfer: `tx-${inst}-models`,
              part: 0,
              last: true,
              kind: "models",
              items: [{ kind: "catalog", defaultState: "unknown" }],
            });
          } else if (kind === "agents") {
            owner.receive({
              t: "catalog.chunk",
              directory,
              instance: inst,
              generation: `g-${inst}`,
              revision: 1,
              transfer: `tx-${inst}-agents`,
              part: 0,
              last: true,
              kind: "agents",
              items: [],
            });
          }
        }
        return Promise.resolve();
      },
    });
    return owner;
  };
  const ownerA = makeLeaseOwner("inst-a");
  const ownerB = makeLeaseOwner("inst-b");
  const leaseA = ownerA.acquire("/shared");
  const leaseB = ownerB.acquire("/shared");
  let activeLease = leaseA;

  const composer = createComposerSelection({
    directoryCatalog: leaseA,
    activeDirectoryCatalog: () => activeLease,
    connection: () => ({ key: 1, connected: true, agents: true, models: true }),
    load: {
      agents: () => Promise.resolve([]),
      models: () => Promise.resolve({ providers: [], defaultState: "unknown" }),
    },
    draft: () => emptyDraft(),
    change: () => emptyDraft(),
    context: () => ({}),
    prefs: {
      get: () => ({}),
      set: () => Promise.resolve(),
    } as never,
    factory: createState,
  });

  try {
    await flush();
    // Switch active lease to inst-b while construction-time directoryCatalog was leaseA.
    activeLease = leaseB;
    demands.length = 0;
    refreshes.length = 0;

    composer.openModels();
    composer.openAgents();
    await flush();
    assert(
      demands.some((d) => d.startsWith("inst-b:models")),
      `expected inst-b models demand, got ${JSON.stringify(demands)}`,
    );
    assert(
      demands.some((d) => d.startsWith("inst-b:agents")),
      `expected inst-b agents demand, got ${JSON.stringify(demands)}`,
    );

    await composer.refreshModels();
    await composer.refreshAgents();
    assert(
      refreshes.some((r) => r.startsWith("inst-b:models")),
      `expected inst-b models refresh, got ${JSON.stringify(refreshes)}`,
    );
    assert(
      refreshes.some((r) => r.startsWith("inst-b:agents")),
      `expected inst-b agents refresh, got ${JSON.stringify(refreshes)}`,
    );
  } finally {
    composer.dispose();
    leaseA.release();
    leaseB.release();
    ownerA.stop();
    ownerB.stop();
  }
});

Deno.test("Item #3a: catalog demand waiter wakes on watchFailure and recovers a missing transfer on re-demand", async () => {
  // Part 1: waiter parked on digesting wakes when reconnect watch fails.
  let watchCount = 0;
  const secondWatch = Promise.withResolvers<DirectoryCatalog>();
  const owner1 = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    watch: (directory) => {
      watchCount++;
      if (watchCount === 1) {
        return {
          result: Promise.resolve(
            makeCatalog(directory, "host", "g1", "digesting", 0),
          ),
          release() {},
        };
      }
      return { result: secondWatch.promise, release() {} };
    },
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
  });
  const lease1 = owner1.acquire("/p");
  try {
    let settled = false;
    const waiting = lease1.ready("models").then(() => {
      settled = true;
    });
    await flush();
    assertEquals(settled, false);
    // Reconnect keeps digesting catalog while restarting watch; watchFailure must wake waiter.
    owner1.reconnect?.();
    await flush();
    assertEquals(settled, false);
    secondWatch.reject(new Error("watch failed on reconnect"));
    await flush();
    assertEquals(
      settled,
      true,
      "ready('models') must wake when watchFailure arrives",
    );
    await waiting;
  } finally {
    lease1.release();
    owner1.stop();
  }

  // Part 2: missing transfer / final chunk recovery on subsequent demand.
  let demandCalls = 0;
  const owner2 = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    watch: (directory) => ({
      result: Promise.resolve(
        makeCatalog(directory, "host", "g1", "digesting", 0),
      ),
      release() {},
    }),
    demand: () => {
      demandCalls++;
      return Promise.resolve();
    },
    refresh: () => Promise.resolve(),
  });
  const lease2 = owner2.acquire("/p");
  try {
    // First demand resolves RPC without chunks ever completing (missing transfer).
    const firstWait = lease2.ready("models");
    await flush();
    assertEquals(demandCalls, 1);

    // Partial chunk arrives with last: false, final chunk missing.
    owner2.receive({
      t: "catalog.chunk",
      directory: "/p",
      instance: "host",
      generation: "g1",
      revision: 1,
      transfer: "tx-dropped",
      part: 0,
      last: false,
      kind: "models",
      items: [],
    });

    // A second ready("models") must reissue demand instead of silently skipping.
    const secondWait = lease2.ready("models");
    await flush();
    assertEquals(
      demandCalls,
      2,
      "second demand must reissue when prior demand left state digesting",
    );

    // Deliver complete chunk so both waiters settle cleanly.
    owner2.receive({
      t: "catalog.chunk",
      directory: "/p",
      instance: "host",
      generation: "g1",
      revision: 1,
      transfer: "tx-ok",
      part: 0,
      last: true,
      kind: "models",
      items: [{ kind: "catalog", defaultState: "unknown" }],
    });
    await Promise.all([firstWait, secondWait]);
  } finally {
    lease2.release();
    owner2.stop();
  }
});

Deno.test("Item #3b: server-catalogs re-establishes watch and reissues borrowed demand on harness-connected edge with same key", async () => {
  const watches: unknown[] = [];
  const demands: unknown[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "catalogs.watch") {
      watches.push(frame.params);
      replyRequest(
        connection.rpc,
        frame,
        makeCatalog("/p", "host", `g-${watches.length}`, "digesting", 0),
      );
    } else if (frame.t === "request" && frame.method === "catalogs.demand") {
      demands.push(frame.params);
      replyRequest(connection.rpc, frame, null);
    } else if (frame.t === "request" && frame.method === "frecency.list") {
      replyRequest(connection.rpc, frame, { revision: 0, entries: [] });
    }
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);

  const serverState = {
    id: "local",
    capabilities: ["catalogs"],
    harness: "connected" as const,
  };
  const sc = createServerCatalogs({
    factory: createState,
    index: { getMetadata: () => undefined },
    server: () => serverState as never,
    connection: () => connection,
    catalogTarget: () => "",
    declares: () => true,
    visibleProject: () => ({ sidecarId: "local", directory: "/p" }),
    selection: () => undefined,
  });

  try {
    sc.receive("local", {
      t: "welcome",
      version: 1,
      server: "local",
      harness: "connected",
      capabilities: ["catalogs"],
      requests: { window: "w", principal: "p" },
    } as never);
    await flush();
    assertEquals(watches.length, 1);
    const demandsBefore = demands.length;
    assert(demandsBefore >= 1);

    // Harness drops to reconnecting, then returns to connected on the SAME visible key.
    sc.receive("local", { t: "harness", state: "reconnecting" });
    await flush();
    sc.receive("local", { t: "harness", state: "connected" });
    await flush();

    assertEquals(
      watches.length,
      2,
      "harness-connected edge must re-establish watch even when visible key is unchanged",
    );
    assert(
      demands.length > demandsBefore,
      "harness-connected edge must reissue borrowed demand",
    );
  } finally {
    sc.stop();
    connection.rpc.close();
  }
});

Deno.test("Item #4: transcript superseded read with unchanged witness schedules bounded successor and never orphans loading", async () => {
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      requests.push(frame);
    }
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);

  const target = { sidecarId: "server", sessionID: "a" };
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
  });
  owner.setDemand({
    scope: { sidecarId: "server", directory: "/a" },
    sessions: [target],
    selected: target,
  });
  const transcript = owner.get(target)!;
  const sameWitness = {
    owner: { sessionID: "a", instanceID: "inst-1" },
    version: { kind: "fixture", seq: 1 },
  } as never;

  try {
    await flush();
    assertEquals(transcript.state.loading, true);
    const req1 = requests.shift();
    assert(req1, "expected initial session.messages request");

    // Reply 1: establishes witness seq=1 (advanced from undefined) -> schedules req2.
    replyRequest(connection.rpc, req1, supersededTranscript(sameWitness));
    await flush();

    const req2 = requests.shift();
    assert(
      req2,
      "superseded read while loading must schedule successor read",
    );

    // Reply 2: unchanged already-consumed witness seq=1 -> must NOT loop and MUST clear loading!
    replyRequest(connection.rpc, req2, supersededTranscript(sameWitness));
    await flush();

    assertEquals(requests.length, 0, "must not loop on unchanged witness");
    assertEquals(
      transcript.state.loading,
      false,
      "loading must clear when superseded read settles without successor",
    );
    assertEquals(transcript.state.continuity, "missing");

    // Verify recovery works when a fresh refetch succeeds:
    const retry = transcript.refetch();
    await flush();
    const req3 = requests.shift();
    assert(req3);
    const msg: Message = {
      id: "m1",
      sessionID: "a",
      role: "user",
      time: { created: 1 },
      parts: [],
    };
    replyRequest(connection.rpc, req3, fixturePage("a", [msg]));
    await retry;
    await flush();
    assertEquals(transcript.state.loading, false);
    assertEquals(transcript.state.messageIDs, ["m1"]);
  } finally {
    owner.stop();
    connection.rpc.close();
  }
});

Deno.test("Commit 2 named helpers enforce key, routing, waiter, reconnect, and supersession invariants", () => {
  assertEquals(sessionCatalogLeaseKey(undefined), undefined);
  assertEquals(
    sessionCatalogLeaseKey({ directory: "/p", owner: "a" }) !==
      sessionCatalogLeaseKey({ directory: "/p", owner: "b" }),
    true,
  );

  const leaseA = { state: {} } as never;
  const leaseB = { state: {} } as never;
  assertEquals(
    resolveActiveDirectoryCatalog({
      directoryCatalog: leaseA,
      activeDirectoryCatalog: () => leaseB,
    }),
    leaseB,
  );
  assertEquals(
    resolveActiveDirectoryCatalog({ directoryCatalog: leaseA }),
    leaseA,
  );

  assertEquals(
    catalogDemandWaitSettled({
      active: true,
      alive: true,
      hasWatchFailure: false,
      hasReadFailure: false,
      kindState: "digesting",
    }),
    false,
  );
  assertEquals(
    catalogDemandWaitSettled({
      active: true,
      alive: true,
      hasWatchFailure: true,
      hasReadFailure: false,
      kindState: "digesting",
    }),
    true,
  );

  assertEquals(
    shouldReuseCatalogDemand(
      { intent: "consumer", work: undefined },
      "consumer",
      "digesting",
    ),
    false,
  );
  assertEquals(
    shouldReuseCatalogDemand(
      { intent: "consumer", work: Promise.resolve() },
      "consumer",
      "digesting",
    ),
    true,
  );
  assertEquals(
    shouldReuseCatalogDemand(
      { intent: "warm", work: undefined },
      "consumer",
      "ready",
    ),
    true,
  );

  const states = new Map<string, "connected" | "reconnecting">();
  assertEquals(
    harnessReconnectCatalogTargets([["host", "connected"]], states),
    [],
  );
  assertEquals(
    harnessReconnectCatalogTargets([["host", "reconnecting"]], states),
    [],
  );
  assertEquals(
    harnessReconnectCatalogTargets([["host", "connected"]], states),
    ["host"],
  );

  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: true,
      loading: true,
      hasContentOrBaseline: false,
    }),
    { kind: "schedule-successor" },
  );
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: true,
      hasContentOrBaseline: false,
    }),
    { kind: "clear-loading-missing" },
  );
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: true,
      hasContentOrBaseline: true,
    }),
    { kind: "clear-loading-retained" },
  );
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: false,
      hasContentOrBaseline: true,
    }),
    { kind: "noop" },
  );
});
