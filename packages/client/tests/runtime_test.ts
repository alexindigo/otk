// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { type CapabilityName, entityKey, type IndexEntry } from "@otk/protocol";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";
import { manualHistory } from "../../../tests/support/manual-history.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import {
  FakeHost,
  type FakeHostOptions,
  hostFailure,
} from "../../../tests/story/kit/fake-host.ts";
import { drain, until } from "../../../tests/story/kit/waits.ts";
import type { DesktopMessage, DesktopPort } from "../desktop-bridge.ts";
import { createDisclosures } from "../disclosure.ts";
import { presentedEntity } from "../entity-state.ts";
import { projectHash } from "../project-navigation.ts";
import { createClientRuntime } from "../runtime.ts";
import { createState } from "../state.ts";

const { api } = new FakeHost();

function sessionRow(id: string, directory: string): IndexEntry {
  return {
    id,
    directory,
    projectID: "p",
    title: id,
    status: "idle",
    archived: false,
    timeCreated: 1,
    timeUpdated: 1,
    digest: { state: "ready", revision: 1, turns: {} },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

/** A runtime on a manual environment, plain state and a scripted host. */
function runtime(
  environment = manualEnvironment(),
  hostOptions: FakeHostOptions = {},
  history = manualHistory(),
  desktop?: DesktopPort,
) {
  const host = new FakeHost({ now: environment.now, ...hostOptions });
  const reports: unknown[] = [];
  const reloads: number[] = [];
  const built = createClientRuntime(environment, {
    factory: createState,
    api,
    reportOperation: (report) => void reports.push(report),
    confirm: () => Promise.resolve(true),
    forkReplyTime: (at) => String(at),
    disclosures: () => createDisclosures({ factory: createState }),
    retireTranscriptScope: () => {},
    presence: () => ({ focused: true, visible: true }),
    reloadPage: () => void reloads.push(environment.now()),
    exportCheckpoint: () => {},
    desktop,
    history,
    transport: host.boundaries(),
  });
  return { runtime: built, environment, host, reports, reloads };
}

Deno.test("client runtime composes and disposes without a browser page", async () => {
  assert(!("document" in globalThis), "the test runs without a DOM");
  assert(!("window" in globalThis), "the test runs without a window");
  const { runtime: client, environment } = runtime();
  assertStrictEquals(client.environment, environment);
  assertStrictEquals(client.storage, environment.areas.localStorage);
  assertEquals(client.session.state.selection, undefined);
  assertEquals(client.navigation.state.settings, false);
  assertEquals(
    client.deletedRecoveries({ sidecarId: "s", sessionID: "x" }),
    [],
  );
  // The tab's attachment scope is kept in the environment's session area.
  assert(
    environment.areas.sessionStorage.getItem(
      `otk.reload-files.v1:${api.href}`,
    ),
  );
  await client.reload.ready;
  client.dispose();
  client.dispose();
});

Deno.test("client runtime checkpoints on page exit only until disposed", async () => {
  const { runtime: client, environment } = runtime();
  await client.reload.ready;
  const checkpoint = `otk.reload.v1:${api.href}`;
  const written = () =>
    Array.from(
      { length: environment.areas.sessionStorage.length },
      (_, i) => environment.areas.sessionStorage.key(i)!,
    ).filter((key) => key.startsWith(checkpoint));
  environment.exitPage();
  assert(written().length > 0, "page exit writes the reload checkpoint");
  for (const key of written()) environment.areas.sessionStorage.removeItem(key);
  client.dispose();
  environment.exitPage();
  assertEquals(written(), []);
});

Deno.test("a disposed runtime stops following the page's history and leaves a later page's listener alone", async () => {
  const history = manualHistory();
  const visit = (directory: string) => {
    const hash = projectHash({ sidecarId: "local", directory });
    history.history.pushState(null, "", hash);
    history.history.go(0);
  };
  const { runtime: first } = runtime(undefined, undefined, history);
  const { runtime: second } = runtime(undefined, undefined, history);
  const { runtime: third } = runtime(undefined, undefined, history);
  const project = (client: typeof first) =>
    client.navigation.state.project?.directory;
  await Promise.all([first, second, third].map((c) => c.reload.ready));
  first.navigation.start();
  visit("/a");
  assertEquals(project(first), "/a");
  first.dispose();
  visit("/b");
  assertEquals(project(first), "/a");

  // The shell stops navigation itself before it disposes the runtime.
  second.navigation.start();
  second.navigation.stop();
  third.navigation.start();
  second.dispose();
  visit("/c");
  assertEquals(project(third), "/c");
  third.dispose();
});

Deno.test("a page's session owner reaches the runtime's resources before the index names it", async () => {
  const instance = (id: string, capabilities: CapabilityName[]) => ({
    id,
    kind: id,
    version: "1",
    label: id,
    status: "connected" as const,
    capabilities,
  });
  const { runtime: client, environment, host } = runtime(undefined, {
    roster: {
      default: "host",
      instances: [instance("host", []), instance("ctr", ["prompt"])],
    },
  });
  const page = fixturePage("s1");
  host.on("session.messages", {
    reply: {
      result: { ...page, session: { ...page.session, owner: "ctr" } },
    },
  }).allowSubscriptions("s1");
  try {
    await client.reload.ready;
    client.sidecars.start();
    await until(() => host.connected, "the server welcomed", {
      advance: { environment, stepMs: 500, maxMs: 30_000 },
    });
    assertEquals(client.resources.declares("local", "prompt", "s1"), false);
    client.session.open({ sidecarId: "local", sessionID: "s1" });
    await until(
      () => client.session.state.info?.owner === "ctr",
      "the session page",
      { observe: () => host.calls.map((c) => [c.method, c.status]) },
    );
    assertEquals(client.index.getMetadata("local", "s1"), undefined);
    assertEquals(client.resources.declares("local", "prompt", "s1"), true);
  } finally {
    client.resources.stop();
    client.dispose();
  }
});

Deno.test("the desktop app follows the server's Programs and the project on screen until the runtime is disposed", async () => {
  const sent: DesktopMessage[] = [];
  const take = async () => {
    await drain();
    return sent.splice(0);
  };
  const history = manualHistory();
  const { runtime: client, host } = runtime(undefined, undefined, history, {
    send: (message) => void sent.push(message),
  });
  const program = (id: string, name: string) => ({
    id,
    name,
    named: true,
    origin: "user" as const,
  });
  const programs = (revision: number, name: string) =>
    host.push({
      t: "programs",
      revision,
      auto: false,
      programs: [program("acme", name)],
      members: { "/acme": { program: "acme", by: "user" } },
    });
  try {
    await client.reload.ready;
    client.sidecars.start();
    client.navigation.start();
    await until(() => host.connected, "the server welcomed");
    assertEquals(
      (await take()).filter(({ type }) => type === "programs"),
      [],
      "an unloaded list is not an empty list",
    );
    host.push({
      t: "projects.order",
      revision: 1,
      projects: [{ id: "/acme", directories: ["/acme"] }],
    });
    programs(1, "Acme");
    assertEquals((await take()).filter(({ type }) => type === "programs"), [
      { type: "programs", programs: [{ id: "acme", name: "Acme" }] },
    ]);
    history.history.pushState(
      null,
      "",
      projectHash({ sidecarId: "local", directory: "/acme" }),
    );
    history.history.go(0);
    assertEquals((await take()).at(-1), {
      type: "currentProgram",
      programId: "acme",
    });
    programs(2, "Acme Corp");
    assertEquals(await take(), [
      { type: "programs", programs: [{ id: "acme", name: "Acme Corp" }] },
    ]);
    // Received, but not yet published: disposal also closes the socket, so
    // nothing can arrive after it.
    programs(3, "Too late");
    assertEquals(
      client.resources.programs("local").programs.map(({ name }) => name),
      ["Too late"],
    );
    client.dispose();
    assertEquals(await take(), []);
    assertEquals(host.connected, undefined);
  } finally {
    client.resources.stop();
    client.dispose();
  }
});

Deno.test("a transcript timer inside the runtime fires only when its environment advances", async () => {
  const { runtime: client, environment, host } = runtime();
  host.on("session.messages", {
    times: 1,
    reply: { error: { ...hostFailure("busy"), retry: "same-intent" } },
  }).on("session.messages", { reply: { result: fixturePage("s1") } })
    .allowSubscriptions("s1");
  const reads = () => host.callsTo("session.messages").length;
  try {
    await client.reload.ready;
    client.sidecars.start();
    await until(() => host.connected, "the server welcomed");
    client.session.open({ sidecarId: "local", sessionID: "s1" });
    await until(
      () => client.session.state.continuity === "missing",
      "the failed read",
      { observe: () => client.session.state },
    );
    environment.advance(fixtureMessagePolicy.retryms - 1);
    await drain();
    assertEquals(reads(), 1, "the retry waits for the environment");
    environment.advance(1);
    await until(
      () => client.session.state.continuity === "ready",
      "the retried read",
      { observe: () => [reads(), client.session.state.continuity] },
    );
    assertEquals(reads(), 2);
  } finally {
    client.session.stop();
    client.resources.stop();
    client.dispose();
  }
});

Deno.test("an opened transcript stays loaded until its project is put away", async () => {
  const { runtime: client, host } = runtime();
  const opened = { sidecarId: "local", sessionID: "s1" };
  const inbox = (inactive: boolean) => ({
    projects: [{ directory: "/p", lastVisit: 1, inactive, added: true }],
    tasks: [],
    pathTemplates: [],
    seen: {},
    finishes: {},
    entities: {
      [entityKey("project", "/p")]: presentedEntity("project", "/p", "none"),
    },
  });
  host.on("session.messages", {
    reply: (call) => ({
      result: fixturePage((call.params as { sessionID: string }).sessionID),
    }),
  }).allowSubscriptions("s1", "s2");
  const temperature = () =>
    client.session.transcripts.get(opened)?.state.temperature;
  try {
    await client.reload.ready;
    client.sidecars.start();
    await until(() => host.connected, "the server welcomed");
    host.push({
      t: "index.snapshot",
      rev: 1,
      entries: ["s1", "s2"].map((id) => sessionRow(id, "/p")),
    });
    host.push({
      t: "inbox.snapshot",
      generation: "retention",
      revision: 0,
      inbox: inbox(false),
    });
    client.session.open(opened);
    await until(
      () => client.session.state.continuity === "ready",
      "the opened session",
    );
    client.session.open({ ...opened, sessionID: "s2" });
    await drain();
    assertEquals(temperature(), "warm");
    host.push({
      t: "inbox.patch",
      generation: "retention",
      from: 0,
      revision: 1,
      ops: [{ op: "project.upsert", project: inbox(true).projects[0] }],
    });
    await drain();
    assertEquals(temperature(), "cold");
  } finally {
    client.session.stop();
    client.resources.stop();
    client.dispose();
  }
});

Deno.test("a recreated client runtime reuses the retained tab scope", async () => {
  const first = runtime();
  const key = `otk.reload-files.v1:${api.href}`;
  const scope = first.environment.areas.sessionStorage.getItem(key);
  await first.runtime.reload.ready;
  first.runtime.dispose();
  const second = runtime(manualEnvironment({ areas: first.environment.areas }));
  assertEquals(second.environment.areas.sessionStorage.getItem(key), scope);
  await second.runtime.reload.ready;
  second.runtime.dispose();
});

/** Replace browser globals with ones that fail the test when touched. */
function forbidBrowserGlobals() {
  const touched: string[] = [];
  const names = ["WebSocket", "fetch", "localStorage", "sessionStorage"];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of names) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get() {
        // Connections compare readyState with the WebSocket.OPEN constant;
        // only constructing a page socket counts as touching it.
        if (name !== "WebSocket") {
          touched.push(`${name} ${new Error().stack?.split("\n")[3]?.trim()}`);
          throw new Error(`browser global ${name}`);
        }
        return class {
          static readonly CONNECTING = 0;
          static readonly OPEN = 1;
          static readonly CLOSING = 2;
          static readonly CLOSED = 3;
          constructor() {
            touched.push("new WebSocket");
            throw new Error("browser global WebSocket constructed");
          }
        };
      },
    });
  }
  return {
    touched,
    restore() {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    },
  };
}

Deno.test("a runtime with two servers connects through test boundaries and disposes without browser globals", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const local = new FakeHost({
    base: "http://local.test",
    now: environment.now,
  });
  const remote = new FakeHost({
    base: "http://remote.test",
    now: environment.now,
  });
  environment.areas.localStorage.setItem(
    "otk.sidecars",
    JSON.stringify([
      { id: "remote", label: "Remote", baseUrl: "http://remote.test" },
    ]),
  );
  const hostOf = (url: URL | string) =>
    new URL(url).hostname === "remote.test" ? remote : local;
  const presenceListeners = new Set<() => void>();
  const globals = forbidBrowserGlobals();
  try {
    const client = createClientRuntime(environment, {
      factory: createState,
      api: local.api,
      reportOperation: () => {},
      confirm: () => Promise.resolve(true),
      forkReplyTime: (at) => String(at),
      disclosures: () => createDisclosures({ factory: createState }),
      retireTranscriptScope: () => {},
      presence: () => ({ focused: true, visible: true }),
      observePresence: (listener) => {
        presenceListeners.add(listener);
        return () => presenceListeners.delete(listener);
      },
      reloadPage: () => {},
      exportCheckpoint: () => {},
      history: manualHistory(),
      transport: {
        socket: (url) => hostOf(url).socket(url),
        fetcher: (input, init) =>
          hostOf(input instanceof Request ? input.url : input).fetcher(
            input,
            init,
          ),
      },
    });
    assertEquals(
      client.sidecars.state.list.map(({ id }) => id).sort(),
      ["local", "remote"],
    );
    assertEquals(presenceListeners.size, 1, "the view observes presence");
    await client.reload.ready;
    client.sidecars.start();
    await until(
      () => local.connected && remote.connected,
      "both servers welcomed",
      {
        observe: () => ({
          local: local.connections,
          remote: remote.connections,
          calls: [local, remote].map((host) =>
            host.calls.map(({ method, status }) => [method, status])
          ),
          violations: [...local.violations, ...remote.violations],
          touched: globals.touched,
          list: client.sidecars.state.list.map((
            { id, status },
          ) => [id, status]),
        }),
        advance: { environment, stepMs: 500, maxMs: 30_000 },
      },
    );
    assertEquals(local.callsTo("session").length, 1);
    assertEquals(remote.callsTo("session").length, 1);
    for (const listener of presenceListeners) listener();
    await drain();
    client.resources.stop();
    client.dispose();
    assertEquals(presenceListeners.size, 0, "dispose releases presence");
    await drain();
    assertEquals(globals.touched, [], "no browser global was touched");
  } finally {
    globals.restore();
  }
});

Deno.test("the runtime delivers accepted frames to the session and a removal retires its server", async () => {
  const { runtime: client, environment, host } = runtime();
  host.on("session.messages", { reply: { result: fixturePage("s1") } })
    .allowSubscriptions("s1");
  const frames: string[] = [];
  const { receive, removeServer } = client.session;
  client.session.receive = (id, frame) => {
    if (!frame.t.startsWith("request.")) frames.push(`${id} ${frame.t}`);
    receive(id, frame);
  };
  const removed: string[] = [];
  client.session.removeServer = (id) => {
    removed.push(id);
    removeServer(id);
  };
  try {
    await client.reload.ready;
    client.sidecars.start();
    await until(() => host.connected, "the server welcomed", {
      advance: { environment, stepMs: 500, maxMs: 30_000 },
    });
    client.session.open({ sidecarId: "local", sessionID: "s1" });
    await until(
      () => client.session.state.continuity === "ready",
      "the session page",
    );
    assertEquals(frames, ["local welcome"]);
    // A patch without its baseline is refused by the index.
    client.resources.receive("local", {
      t: "index.patch",
      rev: 7,
      ops: [],
    });
    assertEquals(frames, ["local welcome"], "a refused frame stops there");
    client.resources.receive("local", {
      t: "index.snapshot",
      rev: 1,
      entries: [],
    });
    assertEquals(frames, ["local welcome", "local index.snapshot"]);

    client.resources.remove("local");
    assertEquals(removed, ["local"]);
    assertEquals(client.session.state.selection, undefined);
    assertEquals(
      client.session.transcripts.get({ sidecarId: "local", sessionID: "s1" }),
      undefined,
    );
  } finally {
    client.session.stop();
    client.resources.stop();
    client.dispose();
  }
});

Deno.test("dispose alone releases the open session and its server's connection", async () => {
  const { runtime: client, environment, host } = runtime();
  host.on("session.messages", { reply: { result: fixturePage("s1") } })
    .allowSubscriptions("s1");
  await client.reload.ready;
  client.sidecars.start();
  await until(() => host.connected, "the server welcomed", {
    advance: { environment, stepMs: 500, maxMs: 30_000 },
  });
  client.session.open({ sidecarId: "local", sessionID: "s1" });
  await until(
    () => client.session.state.continuity === "ready",
    "the session page",
  );
  const sent = (t: string) => host.frames.filter(({ frame }) => frame.t === t);
  assertEquals(host.openSubscriptions().map((sub) => sub.sessionID), ["s1"]);
  assertEquals(sent("unsubscribe"), []);
  const unscripted = host.violations.length;
  try {
    client.dispose();
    await drain();
    assertEquals(host.openSubscriptions(), []);
    // The session let go itself; closing the socket would only drop it.
    assertEquals(sent("unsubscribe").map(({ frame }) => frame), [
      { t: "unsubscribe", sessionID: "s1" },
    ]);
    assertEquals(host.connections.map(({ state }) => state), ["closed"]);
    environment.advance(60_000);
    await drain();
    assertEquals(host.connections.length, 1, "nothing connects again");
    assertEquals(host.violations.length, unscripted, "nothing is sent late");
  } finally {
    // The shell's own stops stay safe beside it, in either order.
    client.session.stop();
    client.resources.stop();
    client.dispose();
  }
});

Deno.test("a runtime without local storage never reads the page's principal", () => {
  const page = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const read: string[] = [];
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      read.push("localStorage");
      return undefined;
    },
  });
  try {
    const environment = manualEnvironment();
    const { runtime: client } = runtime({
      ...environment,
      storage: {
        area: (kind) =>
          kind === "localStorage" ? undefined : environment.areas[kind],
        inPage: () => true,
      },
    });
    assertEquals(client.storage, null);
    client.resources.localCache?.("local");
    client.resources.stop();
    client.dispose();
    assertEquals(read, []);
  } finally {
    if (page) Object.defineProperty(globalThis, "localStorage", page);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

Deno.test("the runtime tells the user when the principal or server list cannot be saved", async () => {
  for (const failing of ["otk.cache.principal.v1:", "otk.sidecars"]) {
    const environment = manualEnvironment({ now: 1_000 });
    const { localStorage } = environment.areas;
    localStorage.setItem(
      "otk.sidecars",
      JSON.stringify([
        { id: "remote", label: "Remote", baseUrl: "http://remote.test" },
      ]),
    );
    const save = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (key, value) => {
      if (key.startsWith(failing)) {
        throw new DOMException("full", "QuotaExceededError");
      }
      save(key, value);
    };
    const { runtime: client, host, reports } = runtime(environment);
    const notices = () =>
      reports.filter((report) =>
        JSON.stringify(report).includes("Browser storage is unavailable")
      ).length;
    try {
      await client.reload.ready;
      assertEquals(notices(), 0);
      client.sidecars.remove("remote");
      client.sidecars.start();
      await until(() => host.connected, "the server welcomed");
      assertEquals(notices(), 1, failing);
    } finally {
      client.resources.stop();
      client.dispose();
    }
  }
});

Deno.test("transcript read progress runs on the runtime's environment", async () => {
  const { runtime: client, environment, host } = runtime();
  host.hold("session.messages");
  host.allowSubscriptions("s1");
  try {
    await client.reload.ready;
    client.sidecars.start();
    await until(() => host.connected, "the server welcomed");
    client.session.open({ sidecarId: "local", sessionID: "s1" });
    await until(() => host.pending().length > 0, "the held read");
    const { progress } = client.session.transcripts.get({
      sidecarId: "local",
      sessionID: "s1",
    })!;
    assertEquals(progress!().stalled, undefined);
    environment.advance(60_000);
    assertEquals(progress!().stalled, true);
  } finally {
    client.session.stop();
    client.resources.stop();
    client.dispose();
  }
});

/** Record the session panes the runtime commits to navigation. */
function observedPanes(client: ReturnType<typeof runtime>["runtime"]) {
  const panes: (string | undefined)[] = [];
  const { observePane } = client.navigation;
  client.navigation.observePane = (selection) => {
    panes.push(selection?.sessionID);
    observePane(selection);
  };
  return panes;
}

Deno.test("Settings covers the session pane until it closes", async () => {
  const { runtime: client } = runtime();
  const panes = observedPanes(client);
  await client.reload.ready;
  client.session.open({ sidecarId: "local", sessionID: "s1" });
  await drain();
  assertEquals(panes.at(-1), "s1");
  client.navigation.showSettings();
  await drain();
  assertEquals(panes.at(-1), undefined);
  client.navigation.closeSettings();
  await drain();
  assertEquals(panes.at(-1), "s1");
  client.dispose();
  const count = panes.length;
  client.navigation.showSettings();
  await drain();
  assertEquals(panes.length, count, "a disposed runtime observes nothing");
  client.session.stop();
  client.resources.stop();
});

Deno.test("sign-in covers the session pane", async () => {
  const { runtime: client, host } = runtime();
  host.on("session", {
    reply: () => ({
      result: {
        ...host.sessionStatus() as Record<string, unknown>,
        authenticated: false,
        authType: "password",
      },
    }),
  });
  const panes = observedPanes(client);
  await client.reload.ready;
  client.session.open({ sidecarId: "local", sessionID: "s1" });
  await drain();
  assertEquals(panes.at(-1), "s1");
  client.sidecars.start();
  await until(
    () => client.sidecars.state.list[0].status === "login required",
    "the server to ask for sign-in",
    { observe: () => client.sidecars.state.list[0].status },
  );
  await drain();
  assertEquals(client.session.state.selection?.sessionID, "s1");
  assertEquals(panes.at(-1), undefined);
  client.session.stop();
  client.resources.stop();
  client.dispose();
});
