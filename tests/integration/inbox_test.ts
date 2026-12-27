// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../support/resources.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { basename, join } from "@std/path";
import {
  createInbox,
  HttpRequests,
  inboxProjects,
  SidecarConnection,
} from "@otk/client";
import type {
  InboxSnapshot,
  ProgramsFrame,
  ProjectOrderFrame,
  ServerFrame,
} from "@otk/protocol";
import { OtkDb, ProjectOrderStore, projectsMigrations } from "@otk/store";
import { coreBackendFixture } from "../support/core-backend.ts";
import { cfg, fixture } from "../support/config.ts";
import { waitFor } from "../support/opencode.ts";
import { WsClient } from "../support/ws-client.ts";
import { startApplication } from "../../application.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { originFetch } from "../support/request-wire.ts";

async function consumer(url: string, directory: string) {
  let latest: InboxSnapshot | undefined, socket: WebSocket | undefined;
  const frames: ServerFrame[] = [];
  const connection = new SidecarConnection(url, {
    status() {},
    frame(frame) {
      frames.push(structuredClone(frame));
      model.receive(frame);
      if (model.state.ready) latest = model.state.inbox;
    },
  }, {
    fetcher: originFetch(url),
    socket: (address) =>
      socket = Reflect.construct(WebSocket, [address, {
        headers: { Origin: url },
      }]) as WebSocket,
  });
  const model = createInbox(connection.rpc);
  connection.view({ directory, selected: "tstv1-core", crumbs: [], rows: [] });
  await connection.connect();
  await waitFor(() => latest, Boolean);
  return {
    connection,
    model,
    frames,
    inbox: () => latest!,
    async stop() {
      const closed = new Promise<void>((resolve) =>
        socket!.addEventListener("close", () => resolve(), { once: true })
      );
      connection.stop();
      await closed;
    },
  };
}

test("existing state upgrades to programs; atomic moves publish before rows and survive restart", async () => {
  const root = await fixture();
  const extra = join(root, "second");
  const config = cfg();
  // A pre-programs installation has ranked IDs but no programs migration.
  const old = new OtkDb(join(root, "state"), [projectsMigrations], {
    busyms: 0,
  });
  const order = new ProjectOrderStore(old);
  const user = config.auth.username.toLowerCase() || "local";
  const first = order.create(user, root), second = order.create(user, extra);
  const initialOrder = order.list(user).map(({ id, directories }) => ({
    id,
    directories,
  }));
  await old.close();
  let app = await coreBackendFixture(root);
  let a = await consumer(app.url, root), b = await consumer(app.url, root);
  const last = (frames: ServerFrame[]): ProgramsFrame =>
    frames.findLast((frame) => frame.t === "programs")!;
  const value = ({ revision: _revision, ...value }: ProgramsFrame) => value;
  try {
    for (const client of [a, b]) {
      const start = client.frames.findIndex((f) => f.t === "programs");
      assert(start > client.frames.findIndex((f) => f.t === "welcome"));
      assert(start < client.frames.findIndex((f) => f.t === "index.snapshot"));
      const ranked = client.frames.slice(0, start).findLast((frame) =>
        frame.t === "projects.order"
      );
      assert(ranked);
      const other = { kind: "other", id: "other" } as const;
      const host = { mode: "host" } as const;
      const inherit = { mode: "inherit" } as const;
      assertEquals(value(last(client.frames)), {
        t: "programs",
        auto: false,
        programs: [],
        members: {},
        execution: [
          {
            scope: other,
            setting: inherit,
            desired: host,
            targetKind: "host-default",
            targetOwner: { kind: "host-default", source: "Built-in default" },
            label: "Other",
          },
          ...ranked.projects.toSorted((a, b) => a.id.localeCompare(b.id)).map<
            NonNullable<ProgramsFrame["execution"]>[number]
          >(
            ({ id, directories: [directory] }) => ({
              scope: { kind: "project", id },
              setting: inherit,
              desired: host,
              targetKind: "host-default",
              targetOwner: {
                kind: "host-default",
                source: "From Other (default)",
              },
              // The discovered Host session was not placed under an override.
              explicitHostSessions: 0,
              label: basename(directory),
              directory,
              parentScope: other,
            }),
          ),
        ],
      });
    }
    await app.app.index.projectSeeds([root, extra].map((directory, i) => ({
      directory,
      authority: "current" as const,
      sessionCount: 0,
      lastActivity: 0,
      identities: [{
        source: "native",
        repoID: i === 0 ? "project" : "second",
        recordedRoot: directory,
        canonicalRoot: directory,
        repository: {
          checkout: directory,
          root: directory,
          evidence: "git" as const,
          present: true,
          remote: { key: `github.com/same/project-${i}`, owner: "same" },
        },
      }],
    })));
    const rpc = a.connection.rpc;
    const original = await rpc.call("inbox.get", {});
    await rpc.call("programs.auto", { value: true });
    const ownerProgram = await waitFor(
      () => last(b.frames)?.programs[0],
      (program) => program?.owner === "same",
    );
    const after = await rpc.call("inbox.get", {});
    const withoutPrograms = ({ entities, ...inbox }: InboxSnapshot) => ({
      ...inbox,
      entities: Object.fromEntries(
        Object.entries(entities ?? {}).filter(([, e]) => e.kind !== "program"),
      ),
    });
    assertEquals(withoutPrograms(after.inbox), withoutPrograms(original.inbox));
    assertEquals(
      b.frames.findLast((f) => f.t === "projects.order")?.projects,
      initialOrder,
    );
    const manual = await rpc.call("programs.create", {
      name: "  Manual ",
      projects: [first],
    });
    await waitFor(
      () => last(b.frames)?.programs.some((p) => p.id === manual.id),
      Boolean,
    );
    const begin = b.frames.length;
    await rpc.call("programs.assign", {
      project: first,
      program: null,
      after: second,
    });
    await waitFor(
      () => last(b.frames)?.members[first]?.program === ownerProgram!.id,
      Boolean,
    );
    const emitted = b.frames.slice(begin).filter((f) =>
      f.t === "projects.order" || f.t === "programs"
    );
    assertEquals(emitted.map((f) => f.t), ["projects.order", "programs"]);
    assertEquals(
      emitted[0].t === "projects.order" && emitted[0].projects.map((p) => p.id),
      [second, first],
    );
    const saved = value(last(b.frames));
    await a.stop();
    await b.stop();
    await app.app.stop();
    app = await coreBackendFixture(root);
    a = await consumer(app.url, root);
    b = await consumer(app.url, root);
    assertEquals(value(last(a.frames)), saved);
    assertEquals(value(last(b.frames)), saved);
  } finally {
    await a.stop();
    await b.stop();
    await app.app.stop();
  }
});

// This test exercises multiple project creation intents. Its backend must honor
// the directory (the shared core-only fixture deliberately returns one session).
function projectCreation(app: Awaited<ReturnType<typeof coreBackendFixture>>) {
  app.app.backend.core.createSession = (input) =>
    Promise.resolve({
      ...app.session,
      id: `tstv1-${crypto.randomUUID()}`,
      directory: input.directory,
    });
}

test("inbox RPCs broadcast persisted projects, task ordering, seen and same-batch finishes to two framework-free consumers and survive restart", async () => {
  const root = await fixture();
  let app = await coreBackendFixture(root);
  projectCreation(app);
  let a = await consumer(app.url, root), b = await consumer(app.url, root);
  try {
    const rpc = a.connection.rpc;
    assertEquals(
      a.inbox().projects.map((p) => [p.directory, p.added]),
      [],
    );
    await a.model.openSession("tstv1-core", root);
    assertEquals((await rpc.call("projects.list", {})).length, 0);
    await a.model.act(root, () => Promise.resolve());
    await waitFor(() => a.inbox().projects.length === 1, Boolean);
    assertEquals(await rpc.call("sessions.finishes", {}), {});
    const empty = join(root, "empty");
    await Deno.mkdir(empty);
    const addedEmpty = await rpc.call("projects.add", { directory: empty });
    assertEquals(addedEmpty.directory, empty);
    assertEquals(addedEmpty.added, true);
    assertEquals(addedEmpty.sessionID, undefined);
    await waitFor(() => b.inbox().projects.length === 2, Boolean);
    assertEquals(
      (await rpc.call("projects.list", {})).map((p) => p.directory),
      [root, empty],
    );
    assertEquals(await rpc.call("tasks.list", { directory: empty }), []);
    const first = await rpc.call("tasks.create", {
      directory: root,
      name: "plan",
    });
    const second = await rpc.call("tasks.create", {
      directory: root,
      name: "exec",
    });
    await rpc.call("tasks.rename", { id: first.id, name: "research" });
    await rpc.call("tasks.sessions", {
      id: first.id,
      sessions: ["tstv1-core"],
    });
    await assertRejects(() =>
      rpc.call("tasks.sessions", { id: second.id, sessions: ["tstv1-core"] })
    );
    await rpc.call("tasks.reorder", {
      directory: root,
      ids: [second.id, first.id],
    });
    await waitFor(
      () =>
        b.inbox().tasks[0]?.id === second.id &&
        b.inbox().tasks[1]?.sessions[0] === "tstv1-core",
      Boolean,
    );
    await rpc.call("projects.inactive", { directory: root, inactive: true });
    await waitFor(() => b.inbox().projects[0].inactive, Boolean);
    const entry = app.app.index.get("tstv1-core")!;
    app.app.index.upsert({
      ...entry,
      status: "busy",
      activity: { work: { keys: ["run"], fresh: true } },
    });
    app.app.index.upsert({
      ...entry,
      status: "idle",
      activity: { terminal: 100 },
    });
    await waitFor(
      () => b.inbox().finishes["tstv1-core"] && !b.inbox().projects[0].inactive,
      Boolean,
    );
    const finish = b.inbox().finishes["tstv1-core"];
    assert(finish > 0);
    const projected = inboxProjects([entry], b.model.state.inbox, Date.now());
    assertEquals([projected[0].status, projected[0].unread], [
      "finished",
      true,
    ]);
    // The opening peer can have a different applied Inbox cut from b. Open
    // acknowledges only the terminal the opening peer has actually displayed.
    await waitFor(
      () => a.inbox().entities?.["session:tstv1-core"]?.terminal === finish,
      Boolean,
    );
    await a.model.openSession("tstv1-core", root);
    await waitFor(() => (b.inbox().seen["tstv1-core"] ?? 0) >= finish, Boolean);
    assertEquals(
      inboxProjects([entry], b.model.state.inbox, Date.now())[0].unread,
      false,
    );
    for (const action of ["send", "approve", "answer", "interrupt"]) {
      const before = b.inbox().projects[0].lastVisit;
      await new Promise((resolve) => setTimeout(resolve, 2));
      assertEquals(
        await a.model.act(root, () => Promise.resolve(action)),
        action,
      );
      await waitFor(() => b.inbox().projects[0].lastVisit > before, Boolean);
    }
    await rpc.call("projects.inactive", { directory: root, inactive: true });
    app.app.index.upsert({
      ...entry,
      attention: { ...entry.attention, questions: 1 },
      activity: { inputs: { keys: ["question"], fresh: true } },
    });
    await waitFor(() => !b.inbox().projects[0].inactive, Boolean);
    app.app.index.upsert(entry);
    assertEquals(
      (await rpc.call("sessions.finishes", {}))["tstv1-core"],
      finish,
    );
    await rpc.call("tasks.close", { id: first.id });
    const closed = await waitFor(
      () => b.inbox().tasks.find((t) => t.id === first.id && t.closed),
      Boolean,
    );
    assert(closed?.closeRevision);
    assertEquals(closed.sessions, ["tstv1-core"]);
    assertEquals(closed.name, "research");
    assert(app.app.index.get("tstv1-core"));
    const reopened = await rpc.call("tasks.open", {
      id: first.id,
      sessionID: "tstv1-core",
      closeRevision: closed.closeRevision,
    });
    assertEquals(reopened.id, first.id);
    assertEquals(reopened.closed, undefined);
    await waitFor(
      () =>
        b.inbox().tasks.find((t) => t.id === first.id)?.reopenSession ===
          "tstv1-core",
      Boolean,
    );
    await rpc.call("tasks.close", { id: first.id });
    // Membership edits, not view dismissal, make a root unassigned again.
    await rpc.call("tasks.removeSession", {
      id: first.id,
      sessionID: "tstv1-core",
    });
    const promoted = await a.model.promote(entry);
    await waitFor(
      () => b.inbox().tasks.some((t) => t.id === promoted.id),
      Boolean,
    );
    assertEquals(promoted.sessions, ["tstv1-core"]);
    assertEquals(promoted.name, entry.title);
    assertEquals(
      (await rpc.call("tasks.list", { directory: root })).map((t) => t.id),
      [second.id, first.id, promoted.id],
    );
    await rpc.call("tasks.close", { id: promoted.id });
    await rpc.call("projects.templates", {
      templates: [join(root, "{project}")],
    });
    await waitFor(() => b.inbox().pathTemplates.length === 1, Boolean);
    await a.stop();
    await b.stop();
    await app.app.stop();
    app = await coreBackendFixture(root);
    a = await consumer(app.url, root);
    b = await consumer(app.url, root);
    assertEquals(a.inbox(), b.inbox());
    assertEquals(a.inbox().finishes["tstv1-core"], finish);
    assert(a.inbox().seen["tstv1-core"] >= finish);
    assertEquals(a.inbox().tasks.map((t) => [t.id, t.closed, t.sessions]), [
      [second.id, undefined, []],
      [first.id, true, []],
      [promoted.id, true, ["tstv1-core"]],
    ]);
    assertEquals(a.inbox().projects.map((p) => p.directory), [root, empty]);
    assertEquals(a.inbox().pathTemplates, [join(root, "{project}")]);
    await waitFor(
      async () =>
        JSON.stringify((await a.connection.rpc.call("inbox.get", {})).inbox) ===
          JSON.stringify(a.inbox()),
      Boolean,
    );
  } finally {
    await a.stop();
    await b.stop();
    await app.app.stop();
  }
});

test("project order precedes rows, broadcasts moves and survives a server restart", async () => {
  const root = await fixture();
  const extra = join(root, "discovered"), worktree = join(root, "worktree");
  await Deno.mkdir(extra);
  let app = await coreBackendFixture(root);
  let a = await consumer(app.url, root), b = await consumer(app.url, root);
  function latest(frames: ServerFrame[]): ProjectOrderFrame | undefined {
    return frames.findLast((frame) => frame.t === "projects.order");
  }
  function assertOrderBeforeRows(frames: ServerFrame[]) {
    let admitted: Set<string> | undefined;
    let revision = 0;
    for (const frame of frames) {
      if (frame.t === "projects.order") {
        revision = frame.revision;
        admitted = new Set(
          frame.projects.flatMap((project) => project.directories),
        );
      }
      let rows: string[] | undefined;
      if (frame.t === "index.snapshot") {
        rows = frame.entries.map((p) => p.directory);
      }
      if (frame.t === "index.patch") {
        rows = frame.ops.flatMap((op) =>
          op.op === "upsert" ? [op.entry.directory] : []
        );
      }
      if (frame.t === "inbox.snapshot") {
        rows = [
          ...frame.inbox.projects.map((p) => p.directory),
          ...Object.keys(frame.inbox.summaries ?? {}),
          ...frame.inbox.discovered ?? [],
        ];
      }
      if (frame.t === "inbox.patch") {
        rows = frame.ops.flatMap((op) =>
          op.op === "project.upsert"
            ? [op.project.directory]
            : op.op === "discovery"
            ? op.directories
            : []
        );
      }
      if (frame.t === "inbox.summaries") {
        rows = frame.summaries.map((p) => p.directory);
      }
      if (rows) {
        assert(admitted, `No order before ${frame.t}`);
        for (const directory of rows) {
          assert(
            admitted.has(directory),
            `${frame.t}: ${directory} not admitted at revision ${revision}; admitted: ${
              [...admitted].join(", ")
            }`,
          );
        }
      }
    }
  }
  try {
    assertOrderBeforeRows(a.frames);
    app.app.index.projectSeeds([{
      directory: worktree,
      authority: "current",
      sessionCount: 1,
      lastActivity: 1,
      topology: {
        canonicalRoot: root,
        leafDirectory: worktree,
        repoID: "project",
        parentDirectory: root,
      },
    }]);
    const entry = app.app.index.get("tstv1-core")!;
    app.app.index.upsert({
      ...entry,
      id: "tstv1-worktree",
      directory: worktree,
    });
    await a.connection.rpc.call("projects.templates", {
      templates: [join(root, "{project}")],
    });
    await waitFor(() => b.inbox().discovered?.includes(extra), Boolean);
    const frame = latest(a.frames)!;
    const original = frame.projects.find((p) => p.directories.includes(root))!;
    const discovered = frame.projects.find((p) =>
      p.directories.includes(extra)
    )!;
    assert(original.directories.includes(worktree));
    const { revision } = await a.connection.rpc.call("projects.move", {
      id: discovered.id,
      before: original.id,
    });
    const moved = await waitFor(
      () => latest(b.frames),
      (frame) => frame?.revision === revision,
    );
    assertEquals(moved?.projects.map((p) => p.id).slice(0, 2), [
      discovered.id,
      original.id,
    ]);
    assertOrderBeforeRows(a.frames);
    assertOrderBeforeRows(b.frames);
    await a.stop();
    await b.stop();
    await app.app.stop();
    app = await coreBackendFixture(root);
    a = await consumer(app.url, root);
    b = await consumer(app.url, root);
    assertEquals(latest(a.frames)?.projects, moved?.projects);
    assertOrderBeforeRows(a.frames);
  } finally {
    await a.stop();
    await b.stop();
    await app.app.stop();
  }
});

test("server path-template scanning reads only matching directories, supports suffixes and rejects unbounded wildcard syntax", async () => {
  const root = await fixture(), projects = join(root, "projects");
  await Deno.mkdir(join(projects, "one", "repo"), { recursive: true });
  await Deno.mkdir(join(projects, "two"));
  await Deno.mkdir(join(root, "unrelated"));
  await Deno.writeTextFile(join(projects, "file"), "not a directory");
  const app = await coreBackendFixture(root),
    client = await consumer(app.url, root);
  try {
    const rpc = client.connection.rpc;
    await rpc.call("projects.templates", {
      templates: [
        join(projects, "{project}", "repo"),
        join(root, "absent", "{project}"),
      ],
    });
    assertEquals(await rpc.call("projects.scan", {}), [
      join(projects, "one", "repo"),
    ]);
    await rpc.call("projects.templates", {
      templates: [join(projects, "{project}")],
    });
    assertEquals(await rpc.call("projects.scan", {}), [
      join(projects, "one"),
      join(projects, "two"),
    ]);
    await assertRejects(() =>
      rpc.call("projects.templates", { templates: [join(root, "**")] })
    );
    await assertRejects(() =>
      rpc.call("projects.templates", {
        templates: [join(root, "{project}", "{project}")],
      })
    );
    assertEquals((await rpc.call("inbox.get", {})).inbox.pathTemplates, [
      join(projects, "{project}"),
    ]);
    await assertRejects(() =>
      rpc.call("projects.add", { directory: join(projects, "file") })
    );
    await assertRejects(() =>
      rpc.call("projects.inactive", {
        directory: root,
        inactive: "yes" as never,
      })
    );
  } finally {
    await client.stop();
    await app.app.stop();
  }
});

test("first-run setup and restart retain the same user's inbox metadata", async () => {
  const root = await fixture(), seeded = await coreBackendFixture(root);
  const backend = seeded.app.backend;
  await seeded.app.stop();
  const settings = cfg();
  settings.auth.type = "";
  settings.auth.username = "";
  // Keep the login cookie valid across the two ephemeral listeners.
  settings.auth.cookiename = "otk_inbox_restart";
  settings.server.port = 0;
  settings.state.path = join(root, "fresh-state");
  let app = await startApplication(
    settings,
    InstanceRegistry.standalone(backend),
    root,
  );
  let http: HttpRequests | undefined;
  const clients: WsClient[] = [];
  try {
    const url = `http://127.0.0.1:${app.server.addr.port}`;
    let cookie = "";
    const fetcher = originFetch(url);
    http = new HttpRequests({
      base: new URL(url + "/api/"),
      fetcher: async (input, options) => {
        const response = await fetcher(input, options);
        const header = response.headers.get("set-cookie");
        if (header) cookie = header.split(";")[0];
        return response;
      },
    });
    assertEquals(
      await http.start("setup", {
        type: "password",
        username: "Alice",
        password: "test-password",
      }).result,
      { ok: true },
    );
    assertEquals(
      await http.start("login", {
        username: "Alice",
        password: "test-password",
      }).result,
      { ok: true },
    );
    assert(cookie, "successful login must deliver its cookie with the result");
    const first = new WsClient(url, cookie);
    first.lease({
      directory: root,
      selected: "tstv1-core",
      crumbs: [],
      rows: [],
    });
    clients.push(first);
    await first.connect();
    projectCreation(seeded);
    const empty = join(root, "private");
    await Deno.mkdir(empty);
    const addedPrivate = await first.rpc<
      { directory: string; added: boolean; sessionID?: string }
    >("projects.add", { directory: empty });
    assertEquals(addedPrivate.sessionID, undefined);
    const seen = await first.rpc<number>("sessions.seen", {
      sessionID: "tstv1-core",
      terminal: 0,
    });
    await first.close();
    await app.stop();
    app = await startApplication(
      settings,
      InstanceRegistry.standalone(backend),
      root,
    );
    const second = new WsClient(
      `http://127.0.0.1:${app.server.addr.port}`,
      cookie,
    );
    clients.push(second);
    second.lease({
      directory: root,
      selected: "tstv1-core",
      crumbs: [],
      rows: [],
    });
    await second.connect();
    const inbox =
      (await second.rpc<{ inbox: InboxSnapshot }>("inbox.get", {})).inbox;
    assert(inbox.projects.some((p) => p.directory === empty && p.added));
    assertEquals(inbox.seen["tstv1-core"], seen);
  } finally {
    await http?.stop();
    for (const client of clients) await client.close();
    await app.stop();
  }
});
