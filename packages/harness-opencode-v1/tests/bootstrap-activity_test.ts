// SPDX-License-Identifier: LGPL-3.0-only
import {
  hostedRegistration,
  type HostedSessionMetadata as IndexEntry,
  testAdmission,
} from "../../../tests/support/hosted-registration.ts";
import { test } from "../../../tests/support/resources.ts";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  hostedIndex,
  requireHostedCapability as requireCapability,
} from "../../../tests/support/hosted-registration.ts";
import { cfg, fixture } from "../../../tests/support/config.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import { registration } from "../registration.ts";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";
import { hydratedFacts } from "../hydrated-facts.ts";

test("seed-only reconciliation clears previously observed busy activity using detached metadata on restart", async () => {
  const index = hostedIndex();
  const entry: IndexEntry = {
    id: "opcv1-observed",
    directory: "/observed",
    projectID: "p",
    title: "Observed",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "busy",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  index.upsertMetadata(entry);
  const settings = cfg();
  const root = await fixture();
  settings.harness.db = join(root, "native.db");
  const native = new DatabaseSync(settings.harness.db);
  try {
    native.exec(`
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT,
        project_id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER,
        time_archived INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    `);
    native.prepare("INSERT INTO project VALUES (?, ?)").run(
      entry.projectID,
      entry.directory,
    );
    native.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, ?, NULL)")
      .run(
        "observed",
        entry.directory,
        entry.projectID,
        entry.title,
        entry.timeCreated,
        entry.timeUpdated,
      );
  } finally {
    native.close();
  }
  const records = openReaderStorage(root);
  await hydratedFacts(records.storage).remember(
    [entry],
    new AbortController().signal,
  );
  const errors: unknown[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>, complete = 0;
  const declared = registration(
    settings,
    (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/global/health") {
        return Promise
          .resolve(Response.json({ healthy: true, version: "1.18.34" }));
      }
      if (path === "/session/observed") {
        return Promise.resolve(Response.json({
          id: "observed",
          directory: entry.directory,
          projectID: entry.projectID,
          title: entry.title,
          time: { created: entry.timeCreated, updated: entry.timeUpdated },
        }));
      }
      if (path === "/project") {
        return Promise.resolve(Response.json([{
          id: entry.projectID,
          worktree: entry.directory,
        }]));
      }
      if (path === "/session/status") return Promise.resolve(Response.json({}));
      if (path === "/permission" || path === "/question") {
        return Promise.resolve(Response.json([]));
      }
      assertEquals(path, "/global/event");
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
                ),
              );
              init?.signal?.addEventListener(
                "abort",
                () => controller.close(),
                { once: true },
              );
            },
          }),
        ),
      );
    },
    (_level, message, cause) => {
      if (
        message === "bootstrap" || message.startsWith("harness event")
      ) errors.push({ message, cause });
    },
  );
  const adapter = hostedRegistration(
    declared,
    settings.messages,
    undefined,
    records.storage,
    undefined,
    testAdmission,
  );
  try {
    await adapter.core.start({
      index,
      connection() {},
      indexReset: (values) => index.resetMetadata(values),
      indexUpsert: (value) => index.upsertMetadata(value),
      indexRemove: (id) => index.remove(id),
      content() {},
      invalidate() {},
      bootstrapComplete() {
        complete++;
      },
    });
    await waitFor(() => complete, (n) => n === 1);
    assertEquals(index.getMetadata(entry.id)?.status, "idle");
    index.upsertMetadata(entry);
    stream.enqueue(
      new TextEncoder().encode(
        'data: {"payload":{"type":"server.instance.disposed","properties":{}}}\n\n',
      ),
    );
    await waitFor(() => complete, (n) => n === 2);
    assertEquals(index.getMetadata(entry.id)?.status, "idle");
    assertEquals(errors, []);
    index.upsertMetadata({
      ...entry,
      activity: { terminal: 5, terminalOrigin: "historical" },
    });
    const event = (type: string, properties: object) =>
      stream.enqueue(
        new TextEncoder().encode(`data: ${
          JSON.stringify({
            directory: entry.directory,
            payload: { type, properties },
          })
        }\n\n`),
      );
    event("message.updated", {
      info: {
        role: "assistant",
        id: "new-reply",
        sessionID: "observed",
        parentID: "new-prompt",
        finish: "stop",
        time: { created: 6, completed: 10 },
      },
    });
    // The sink still carries the old terminal's metadata when idle promotes
    // the new candidate to published evidence.
    await waitFor(
      () => index.getMetadata(entry.id)?.timeUpdated,
      (n) => n === 10,
    );
    index.upsertMetadata({
      ...index.getMetadata(entry.id)!,
      activity: { terminal: 5, terminalOrigin: "historical" },
    });
    event("session.idle", { sessionID: "observed" });
    await waitFor(
      () => index.getMetadata(entry.id)?.activity?.terminal,
      (n) => n === 10,
    );
    assertEquals(index.getMetadata(entry.id)?.activity?.terminalOrigin, "live");
  } finally {
    try {
      await adapter.core.stop();
    } finally {
      await records.close();
    }
  }
});

for (
  const database of [
    "missing",
    "incompatible",
    "hints",
    "no hints",
    "query failure",
  ] as const
) {
  test(`bootstrap reconciles candidates or reports unknown activity with ${database} SQLite`, async () => {
    const settings = cfg(), root = await fixture();
    settings.harness.db = join(root, "native.db");
    if (database !== "missing") {
      const db = new DatabaseSync(settings.harness.db);
      db.exec(
        database === "incompatible"
          ? "CREATE TABLE session(id TEXT)"
          : "CREATE TABLE session(id TEXT,directory TEXT,time_updated INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,data TEXT)",
      );
      db.close();
    }
    const seeds = [
      ["busy", "/first"],
      ["retry", "/first"],
      ["parent", "/first"],
      ["permission", "/second"],
      ["question", "/third"],
    ].map(([id, directory]) => ({
      id,
      directory,
      ...(id === "permission" || id === "question"
        ? { parentID: "parent" }
        : {}),
      projectID: "project",
      title: id,
      time: { created: Date.now(), updated: Date.now() },
    }));
    const retry = { type: "retry", attempt: 2, message: "Waiting", next: 123 };
    if (
      database === "hints" || database === "no hints" ||
      database === "query failure"
    ) {
      const db = new DatabaseSync(settings.harness.db);
      const session = db.prepare("INSERT INTO session VALUES(?,?,?)");
      const message = db.prepare("INSERT INTO message VALUES(?,?,?)");
      for (const seed of seeds) {
        session.run(seed.id, seed.directory, seed.time.updated);
        message.run(
          `message-${seed.id}`,
          seed.id,
          database === "query failure" ? "invalid JSON" : JSON.stringify({
            role: "assistant",
            time: database === "hints" ? {} : { completed: Date.now() },
          }),
        );
      }
      db.close();
    }
    const request = {
      id: "pending-permission",
      sessionID: "permission",
      permission: "bash",
      patterns: ["pwd"],
      always: ["*"],
      metadata: { command: "pwd" },
    };
    let stream!: ReadableStreamDefaultController<Uint8Array>,
      ready = 0,
      resets = 0;
    const reads: string[] = [], snapshots: IndexEntry[][] = [];
    const index = hostedIndex();
    const fetcher: typeof fetch = (input, options) => {
      const url = new URL(String(input)),
        directory = url.searchParams.get("directory");
      if (url.pathname === "/global/health") {
        return Promise.resolve(Response.json({ version: "1.18.34" }));
      }
      if (url.pathname === "/experimental/session") {
        return Promise.resolve(
          url.searchParams.has("cursor")
            ? Response.json(seeds.slice(3))
            : Response.json(seeds.slice(0, 3), {
              headers: { "x-next-cursor": "page2" },
            }),
        );
      }
      if (
        ["/session/status", "/permission", "/question"].includes(url.pathname)
      ) {
        reads.push(`${url.pathname}:${directory}`);
        const value = url.pathname === "/session/status"
          ? directory === "/first" ? { busy: { type: "busy" }, retry } : {}
          : url.pathname === "/permission"
          ? directory === "/second" ? [request] : []
          : directory === "/third"
          ? [{ id: "pending-question", sessionID: "question", questions: [] }]
          : [];
        return Promise.resolve(Response.json(value));
      }
      assertEquals(url.pathname, "/global/event");
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              controller.enqueue(new TextEncoder().encode(
                'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
              ));
              options?.signal?.addEventListener(
                "abort",
                () => controller.close(),
                { once: true },
              );
            },
          }),
        ),
      );
    };
    const adapter = hostedRegistration(
      registration(settings, fetcher),
      settings.messages,
    );
    try {
      await adapter.core.start({
        index,
        connection(state) {
          if (state === "connected") {
            snapshots.push([...index.values()]);
            ready++;
          }
        },
        indexReset: (entries) => {
          index.reset(entries);
          resets++;
        },
        indexUpsert: (entry) => index.upsert(entry),
        indexRemove: (id) => index.remove(id),
        content() {},
        bootstrapComplete() {},
        invalidate() {},
      });
      await waitFor(() => ready, (count) => count === 1);
      const check = async () => {
        if (database !== "hints" && database !== "no hints") {
          assertEquals(
            reads,
            [],
            "Unavailable hints must not load every discovered instance",
          );
          assertEquals(
            index.getMetadata("opcv1-busy")?.activityAuthority,
            resets === 1 ? "unknown" : "stale",
          );
          return;
        }
        if (database === "no hints") {
          assertEquals(
            reads,
            [],
            "Compatible idle metadata loaded native instances",
          );
          for (const entry of index.values()) {
            assertEquals(entry.status, "idle");
            assertEquals(entry.attention, {
              permissions: 0,
              questions: 0,
              childPermissions: 0,
              childQuestions: 0,
              errorState: { observations: [], revision: 0 },
            });
          }
          return;
        }
        assertEquals(
          index.get("opcv1-busy")?.status,
          "busy",
          "Already-running work was hidden as idle",
        );
        assertEquals(index.get("opcv1-retry")?.retry, {
          attempt: 2,
          message: "Waiting",
          next: 123,
        });
        assertEquals(index.get("opcv1-permission")?.attention.permissions, 1);
        assertEquals(index.get("opcv1-question")?.attention.questions, 1);
        assertEquals(index.get("opcv1-parent")?.attention.childPermissions, 1);
        assertEquals(index.get("opcv1-parent")?.attention.childQuestions, 1);
        assertEquals(
          (await requireCapability(adapter.capabilities, "permissions")
            .listPermissions("opcv1-parent"))
            .map((r) => r.id),
          [request.id],
        );
        assertEquals(
          reads.splice(0).sort(),
          ["/first", "/second", "/third"].flatMap((dir) =>
            ["/session/status", "/permission", "/question"].map((path) =>
              `${path}:${dir}`
            )
          ).sort(),
        );
      };
      await check();
      assertEquals(
        snapshots[0].find((entry) => entry.id === "opcv1-busy")?.status,
        database === "hints" ? "busy" : "idle",
        "Readiness preceded activity reconciliation",
      );
      stream.enqueue(new TextEncoder().encode(
        'data: {"payload":{"type":"server.instance.disposed","properties":{}}}\n\n',
      ));
      await waitFor(() => resets, (count) => count === 2);
      await check();
    } finally {
      await adapter.core.stop();
      await Deno.remove(root, { recursive: true });
    }
  });
}

for (const failed of ["/session/status", "/permission", "/question"]) {
  test(`per-kind directory inventories retain only failed ${failed} facts across resync`, async () => {
    const settings = cfg(), root = await fixture();
    settings.harness.db = join(root, "native.db");
    const seeds = Array.from({ length: 8 }, (_, i) => ({
      id: `s${i}`,
      directory: `/p${i}`,
      projectID: `p${i}`,
      title: `s${i}`,
      time: { created: Date.now(), updated: Date.now() },
    }));
    const gates = seeds.map(() => Promise.withResolvers<void>());
    const db = new DatabaseSync(settings.harness.db);
    db.exec(
      "CREATE TABLE session(id TEXT,directory TEXT,time_updated INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,data TEXT)",
    );
    for (const seed of seeds) {
      db.prepare("INSERT INTO session VALUES(?,?,?)").run(
        seed.id,
        seed.directory,
        seed.time.updated,
      );
      db.prepare("INSERT INTO message VALUES(?,?,?)").run(
        `m-${seed.id}`,
        seed.id,
        JSON.stringify({ role: "assistant", time: {} }),
      );
    }
    db.close();
    const started = new Set<string>();
    const index = hostedIndex();
    const inventoryErrors: { code: string; message: string }[] = [];
    let stream!: ReadableStreamDefaultController<Uint8Array>,
      round = 0,
      resets = 0,
      ready = 0;
    const fetcher: typeof fetch = async (input, options) => {
      const url = new URL(String(input)), path = url.pathname;
      if (path === "/global/health") {
        return Response.json({ version: "1.18.34" });
      }
      if (path === "/experimental/session") {
        round++;
        return Response.json(seeds);
      }
      if (path === "/global/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
                ),
              );
              options?.signal?.addEventListener(
                "abort",
                () => controller.close(),
                { once: true },
              );
            },
          }),
        );
      }
      const directory = url.searchParams.get("directory")!;
      const i = seeds.findIndex((seed) => seed.directory === directory);
      assertEquals(i >= 0, true);
      if (round === 1) {
        started.add(directory);
        await gates[i].promise;
      } else if (i === 0 && path === failed) {
        return new Response("directory unavailable", { status: 500 });
      }
      if (path === "/session/status") {
        return Response.json({
          [seeds[i].id]: { type: i === 0 || round > 1 ? "busy" : "idle" },
        });
      }
      if (path === "/permission") {
        return Response.json(
          i === 0 && round === 1
            ? [{
              id: "permission",
              sessionID: "s0",
              permission: "bash",
              patterns: ["pwd"],
              always: [],
              metadata: {},
            }]
            : [],
        );
      }
      assertEquals(path, "/question");
      return Response.json(
        i === 0 && round === 1
          ? [{ id: "question", sessionID: "s0", questions: [] }]
          : [],
      );
    };
    const adapter = hostedRegistration(
      registration(settings, fetcher),
      settings.messages,
    );
    try {
      await adapter.core.start({
        index,
        error: (value) => inventoryErrors.push(value),
        connection(state) {
          if (state === "connected") ready++;
        },
        indexReset(entries) {
          index.reset(entries);
          resets++;
        },
        indexUpsert: (entry) => index.upsert(entry),
        indexRemove: (id) => index.remove(id),
        content() {},
        bootstrapComplete() {},
        invalidate() {},
      });
      await waitFor(() => started.size, (count) => count === 1);
      assertEquals(
        started.size,
        1,
        "Candidate inventories must share one reconciliation budget",
      );
      assertEquals(ready, 0);
      gates[0].resolve();
      await waitFor(() => started.size, (count) => count === 2);
      assertEquals(ready, 0, "Readiness preceded all inventories");
      for (const gate of gates) gate.resolve();
      await waitFor(() => ready, (count) => count === 1);
      assertEquals(started.size, 8, "Fallback silently dropped a directory");
      assertEquals(index.get("opcv1-s0")?.status, "busy");
      assertEquals(index.get("opcv1-s0")?.attention.permissions, 1);
      assertEquals(index.get("opcv1-s0")?.attention.questions, 1);
      stream.enqueue(
        new TextEncoder().encode(
          'data: {"payload":{"type":"server.instance.disposed","properties":{}}}\n\n',
        ),
      );
      await waitFor(() => resets, (count) => count === 2);
      assertEquals(
        index.get("opcv1-s0")?.status,
        "busy",
        "Failed inventory erased known work",
      );
      // Decision 6: each inventory owns its freshness and its own absence only.
      assertEquals(
        index.get("opcv1-s0")?.attention.permissions,
        failed === "/permission" ? 1 : 0,
      );
      assertEquals(
        index.get("opcv1-s0")?.attention.questions,
        failed === "/question" ? 1 : 0,
      );
      assertEquals(
        index.get("opcv1-s0")?.activity?.work?.fresh,
        failed !== "/session/status",
      );
      assertEquals(
        index.get("opcv1-s0")?.activity?.permissions?.fresh,
        failed !== "/permission",
      );
      assertEquals(
        index.get("opcv1-s0")?.activity?.inputs?.fresh,
        failed !== "/question",
      );
      assertEquals(index.get("opcv1-s0")?.activity?.permissions?.keys, []);
      assertEquals(index.get("opcv1-s0")?.activity?.inputs?.keys, []);
      assertEquals(
        (await requireCapability(adapter.capabilities, "permissions")
          .listPermissions("opcv1-s0")).map((
            request,
          ) => request.id),
        failed === "/permission" ? ["permission"] : [],
      );
      assertEquals(
        index.get("opcv1-s1")?.status,
        "busy",
        "Failed project blocked healthy reconciliation",
      );
      assertEquals(ready, 1, "Directory failure replaced the connection");
      assertEquals(inventoryErrors, [{
        code: "inventory.activity",
        message: "Could not refresh session activity and pending requests.",
      }]);
      assertEquals(index.getMetadata("opcv1-s0")?.attention.error, undefined);
    } finally {
      for (const gate of gates) gate.resolve();
      await adapter.core.stop();
      await Deno.remove(root, { recursive: true });
    }
  });
}
