// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { runServingTurn } from "@otk/harness";
import {
  Finishes,
  OtkDb,
  programsMigrations,
  Projects,
  readProviderSignIns,
  readSessionOwner,
  readSessionPlacement,
  SessionDirectory,
} from "@otk/store";
import { IndexStore } from "../../../core/index/store.ts";
import { bindWorkerHistory } from "../../../core/storage/history-runtime.ts";
import {
  sessionOwnershipReads,
  workerOwnership,
} from "../../../core/storage/ownership-runtime.ts";
import { admitCreated } from "../../../core/features/session-receipts.ts";
import { projectMetadataAcks } from "../../../core/storage/project-metadata-commands.ts";

Deno.test("project discovery publishes only the acknowledged inventory", async function acknowledgeDiscoveredProjects() {
  const statePath = await Deno.makeTempDir({
    prefix: "project-inventory-worker-",
  });
  try {
    const observed: string[][] = [];
    let install: ReturnType<typeof projectMetadataAcks>;
    const writer = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads(q) {
        const projects = new Projects(q);
        install = projectMetadataAcks(projects);
        projects.listen(() =>
          observed.push(projects.list("user").map((row) => row.directory))
        );
        return projects;
      },
      apply(publication) {
        if (
          publication.name === "projects.discover" ||
          publication.name === "projects.materialize" ||
          publication.name === "projects.reactivate"
        ) return install(publication);
        return undefined;
      },
    });
    try {
      await writer.execute({
        name: "projects.materialize",
        input: { user: "user" },
      });
      const discover = (directories: string[]) =>
        writer.execute({ name: "projects.discover", input: { directories } });
      const discovering = discover(["/a", "/b", "/a"]);
      assertEquals(writer.read.list("user"), []);
      assertEquals(observed, []);
      await discovering;
      assertEquals(observed, [["/a", "/b"]]);
      await assertRejects(() => discover(["/rolled-back", ""]));
      assertEquals(writer.read.find("user", "/rolled-back"), undefined);
      assertEquals(observed, [["/a", "/b"]]);
      assertEquals((await discover(["/a"])).value, []);
      assertEquals(observed, [["/a", "/b"]]);
    } finally {
      await writer.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("provider sign-in history advances only at the worker acknowledgement", async function acknowledgeProviderMethod() {
  const statePath = await Deno.makeTempDir({
    prefix: "provider-method-worker-",
  });
  try {
    const writer = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (q) => () => readProviderSignIns(q, "host", "provider"),
    });
    try {
      const record = (method: string) =>
        writer.execute({
          name: "providerSignIns.record",
          input: { instance: "host", provider: "provider", method },
        });
      const first = record("key");
      assertEquals(writer.read(), []);
      await first;
      const second = record("browser");
      assertEquals(writer.read(), ["key"]);
      await second;
      assertEquals(writer.read(), ["browser", "key"]);
      await record("key");
      assertEquals(writer.read(), ["key", "browser"]);
    } finally {
      await writer.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("a created session joins worker ownership and placement before publication", async function acknowledgeCreatedPlacement() {
  const statePath = await Deno.makeTempDir({ prefix: "placement-worker-" });
  try {
    const writer = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (q) => ({ ownership: sessionOwnershipReads(q) }),
    });
    try {
      const owner = workerOwnership(writer, () => {});
      const sessionAdmission = owner.scope({
        instanceID: "host",
        generation: 1,
        active: () => true,
      });
      const placement = {
        kind: "host-custom",
        source: "explicit-host",
      } as const;
      const changes: string[] = [];
      owner.observePlacement((id) => changes.push(id));
      const created = admitCreated({
        sessionAdmission,
        executionOwner: placement,
      }, {
        id: "tstv1-new",
        directory: "/p",
        projectID: "p",
        title: "new",
        archived: false,
        time: { created: 1, updated: 1 },
      });
      assertEquals(owner.get("tstv1-new"), undefined);
      assertEquals(owner.placement("tstv1-new"), undefined);
      assertEquals(changes, []);
      assertEquals((await created).owner, "host");
      assertEquals(owner.placement("tstv1-new"), placement);
      assertEquals(changes, ["tstv1-new"]);
    } finally {
      await writer.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("session verdicts advance at the acknowledged worker generation", async function acknowledgeNativeVerdicts() {
  const statePath = await Deno.makeTempDir({ prefix: "directory-worker-" });
  try {
    const writer = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (queries) => new SessionDirectory(queries),
    });
    try {
      const input = { instanceID: "host", sessionID: "tstv1-directory" };
      const missing = writer.execute({
        name: "sessionDirectory.missing",
        input,
      });
      assertEquals(writer.read.verdict(input).state, "live");
      assertEquals((await missing).value, { state: "missing", generation: 1 });
      assertEquals(writer.read.isMissing(input.sessionID), true);
      const found = writer.execute({ name: "sessionDirectory.found", input });
      assertEquals(writer.read.verdict(input).state, "missing");
      assertEquals((await found).value, { state: "live", generation: 2 });
      assertEquals(writer.read.isMissing(input.sessionID), false);
    } finally {
      await writer.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});
import {
  claimProvenSession,
  OwnershipMap,
} from "../../../core/index/ownership.ts";
import {
  openApplicationDurableStore,
  readStartupProgramContainer,
} from "../../../core/storage/durable-store.ts";

Deno.test("application history command exposes acknowledged claims and finishes", async () => {
  const statePath = await Deno.makeTempDir({ prefix: "dw-" });
  const published: string[][] = [];
  try {
    const store = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (queries) => ({
        owners: () =>
          queries.all(
            "SELECT session_id FROM session_owners ORDER BY session_id",
          )
            .map((row) => String(row.session_id)),
      }),
      apply(publication) {
        if (publication.name === "startupHistory") {
          published.push(publication.value.claimed);
        }
        return undefined;
      },
    });
    try {
      const command = {
        name: "startupHistory",
        input: {
          instance: "host",
          firstSeen: 1,
          rows: [{ id: "present", parentID: "parent", terminal: 3 }],
        },
      } as const;
      const pending = store.execute(command);
      assertEquals(store.read.owners(), []);
      assertEquals(published, []);
      assertEquals((await pending).value.terminals, [{
        id: "present",
        terminal: 3,
      }]);
      assertEquals(store.read.owners(), ["parent", "present"]);
      assertEquals(published, [["present", "parent"]]);
      await assertRejects(
        () =>
          store.execute({
            ...command,
            input: {
              ...command.input,
              rows: [{ id: "failed", terminal: Number.POSITIVE_INFINITY }],
            },
          }),
        Error,
        "Invalid terminal token",
      );
      assertEquals(store.read.owners(), ["parent", "present"]);
      assertEquals(published, [["present", "parent"]]);
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("the real history worker publishes through the index and read-only finish owner", async function bindHistoryToWal() {
  const statePath = await Deno.makeTempDir({ prefix: "history-runtime-" });
  try {
    const index = new IndexStore();
    const worker = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (queries) => ({
        owners: {
          get: (id: string) => readSessionOwner(queries, id),
          placement: (id: string) => readSessionPlacement(queries, id),
        },
        finishes: new Finishes(queries),
      }),
    });
    try {
      const owners = new OwnershipMap(worker.read.owners, () => {}, {
        async claim(input) {
          return (await worker.execute({ name: "sessionOwners.claim", input }))
            .value;
        },
      });
      const marks: number[] = [];
      worker.read.finishes.listen(({ terminal }) => marks.push(terminal!));
      bindWorkerHistory(index, worker, owners, worker.read.finishes);
      const view = index.scoped(
        owners.scope({ active: () => true, generation: 1, instanceID: "host" }),
      );
      const attention = {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      };
      const { joinedRunning } = await runServingTurn(() => ({
        joinedRunning: view.startupPacket(() =>
          view.upsertMetadata({
            id: "running",
            directory: "/p",
            projectID: "p",
            title: "running",
            archived: false,
            status: "busy",
            timeCreated: 1,
            timeUpdated: 2,
            attention,
          })
        ),
      }));
      assertEquals(index.snapshotEntry("running"), undefined);
      assertEquals(owners.get("running"), undefined);
      await joinedRunning;
      assertEquals(index.snapshotEntry("running")?.status, "busy");
      assertEquals(owners.get("running"), "host");
      const publish = () =>
        runServingTurn(() => ({
          pending: view.startupPacket(
            () =>
              view.upsertMetadata({
                id: "session",
                directory: "/p",
                projectID: "p",
                title: "session",
                activity: { terminal: 8 },
                archived: false,
                status: "idle",
                timeCreated: 1,
                timeUpdated: 2,
                attention,
              }),
            8,
          ),
        }));
      const pending = publish();
      assertEquals(index.snapshotEntry("session"), undefined);
      assertEquals(worker.read.finishes.token("session"), 0);
      await (await pending).pending;
      assertEquals(index.snapshotEntry("session")?.owner, "host");
      assertEquals(worker.read.finishes.token("session"), 8);
      await (await publish()).pending;
      assertEquals(marks, [8]);
    } finally {
      await worker.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("keyed native proof claims a child and its parent before publishing ownership", async function acknowledgeFirstOwner() {
  const statePath = await Deno.makeTempDir({ prefix: "keyed-owners-" });
  try {
    const store = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (queries) => ({
        get: (id: string) => readSessionOwner(queries, id),
        placement: (id: string) => readSessionPlacement(queries, id),
      }),
    });
    try {
      let writes = 0;
      const owner = new OwnershipMap(store.read, () => {}, {
        async claim(input) {
          writes++;
          return (await store.execute({ name: "sessionOwners.claim", input }))
            .value;
        },
      });
      const scopes = (instanceID: string) =>
        owner.scope({ instanceID, generation: 1, active: () => true });
      const host = scopes("host");
      const observed: string[] = [];
      owner.observeAdmission((id) => observed.push(id));
      const pending = claimProvenSession(host, "child", "parent");
      assertEquals(owner.get("parent"), undefined);
      assertEquals(observed, []);
      assertEquals(await pending, true);
      assertEquals(owner.get("parent"), "host");
      assertEquals(observed, ["child", "parent"]);
      assertEquals(await claimProvenSession(host, "child", "parent"), true);
      assertEquals(
        await claimProvenSession(scopes("other"), "new", "parent"),
        false,
      );
      assertEquals(writes, 1);
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("legacy Other policy adopts programs before serving without running unrelated migrations", async function readLegacyProgramPolicy() {
  const statePath = await Deno.makeTempDir({ prefix: "legacy-other-writer-" });
  try {
    const legacy = new OtkDb(statePath, [{
      ...programsMigrations,
      migrations: programsMigrations.migrations.slice(0, 2),
    }], { busyms: 0 });
    try {
      legacy.connection.prepare(
        "INSERT INTO program_containers VALUES (?, ?, ?)",
      )
        .run("other", 1, "legacy-template");
    } finally {
      legacy.close();
    }
    assertEquals(await readStartupProgramContainer(statePath, 0, "other"), {
      program: "other",
      container: true,
      template: "legacy-template",
    });
    const migrated = new OtkDb(statePath, [programsMigrations], { busyms: 0 });
    try {
      assertEquals(
        migrated.connection.prepare(
          "SELECT DISTINCT feature FROM otk_migrations",
        ).all()
          .map((r) => r.feature),
        ["programs"],
      );
    } finally {
      migrated.close();
    }
    const next = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (db) => () =>
        db.get("SELECT mode FROM execution_policy WHERE scope_kind='other'")
          ?.mode,
    });
    try {
      assertEquals(next.read(), "container");
    } finally {
      await next.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("worker bootstrap owns the open upgrade and signing identity before they can be read", async function bootstrapAcknowledgedIdentity() {
  const statePath = await Deno.makeTempDir({ prefix: "bootstrap-owner-" });
  try {
    const store = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (q) => ({
        signing: () => q.get("SELECT id FROM signing_installation")?.id,
        upgraded: () => q.get("SELECT done FROM session_open_upgrade")?.done,
      }),
    });
    try {
      const upgraded = store.execute({
        name: "seen.upgradeOpened",
        input: { user: "local" },
      });
      const identity = store.execute({
        name: "signing.installation",
        input: undefined,
      });
      assertEquals(store.read.upgraded(), undefined);
      assertEquals(store.read.signing(), undefined);
      await upgraded;
      assertEquals(store.read.upgraded(), 1);
      const { value } = await identity;
      assertEquals(store.read.signing(), value);
      assertEquals(
        (await store.execute({
          name: "signing.installation",
          input: undefined,
        })).value,
        value,
      );
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("checkout seed authority and records advance on one acknowledgement", async () => {
  const statePath = await Deno.makeTempDir({ prefix: "seed-writer-" });
  try {
    const store = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (queries) => ({
        scopes: () =>
          queries.all("SELECT scope FROM checkout_history").map((row) =>
            row.scope
          ),
        sources: () =>
          queries.get("SELECT sources FROM checkout_authority WHERE id=1")
            ?.sources,
      }),
    });
    try {
      const pending = store.execute({
        name: "checkoutSeed",
        input: {
          records: [{
            source: "host",
            repoID: "p",
            scope: "/seed",
            canonicalRoot: "/seed",
            leafDirectory: "/seed",
            kind: "checkout",
            availability: "present",
            proven: true,
          }],
          authority: {
            sources: ["host"],
            scopes: [{ source: "host", scope: "/seed", owners: ["p"] }],
          },
        },
      }, "catchup");
      assertEquals(store.read.scopes(), []);
      assertEquals(store.read.sources(), undefined);
      await pending;
      assertEquals(store.read.scopes(), ["/seed"]);
      assertEquals(store.read.sources(), '["host"]');
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});

Deno.test("native project rank command re-reads aliases and acknowledges before they show up", async function seedProjectRankOnAck() {
  const statePath = await Deno.makeTempDir({ prefix: "rank-writer-" });
  try {
    const store = await openApplicationDurableStore({
      statePath,
      busyms: 0,
      reads: (queries) => ({
        aliases: () =>
          queries.all(
            "SELECT directory FROM project_order_aliases ORDER BY directory",
          ).map((row) => row.directory),
      }),
    });
    try {
      const command = {
        name: "projectOrderAdmission",
        input: {
          user: "user",
          replay: true,
          directories: ["/root"],
          revised: [],
          evidence: {
            directories: [{
              directory: "/root",
              topology: { canonicalRoot: "/root", repoID: "repo" },
              retired: false,
            }],
            pairs: [],
          },
        },
      } as const;
      const pending = store.execute(command, "catchup");
      assertEquals(store.read.aliases(), []);
      const { programChanges, ...conflicts } = (await pending).value;
      assertEquals(conflicts, { execution: [], signing: [] });
      assertEquals(programChanges.topologyUser, "user");
      assertEquals(programChanges.order.map(({ user }) => user), ["user"]);
      assertEquals(store.read.aliases(), ["/root"]);
      await store.execute(command, "catchup");
      assertEquals(store.read.aliases(), ["/root"]);
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(statePath, { recursive: true });
  }
});
