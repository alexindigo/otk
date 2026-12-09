// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { IndexMetadata } from "@otk/protocol";
import {
  Checkouts,
  Finishes,
  ProjectOrderStore,
  Projects,
  ProjectTemplates,
  Seen,
  Tasks,
} from "@otk/store";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { inboxObserverAcks } from "../../../core/storage/inbox-observer-commands.ts";
import { projectMetadataAcks } from "../../../core/storage/project-metadata-commands.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";

test("WAL-only Inbox joins native checkout, rank and summaries before seed completion", async function durableInboxRuntime() {
  let inbox: InboxFeature | undefined;
  const index = new IndexStore();
  const removedAtRankAck = Promise.withResolvers<void>();
  let retireAtRankAck: string | undefined;
  let retireOnRankFor: { directory: string; id: string } | undefined;
  const store = await openApplicationDurableStore({
    statePath: await tempDir("inbox-runtime-"),
    busyms: 0,
    reads(query) {
      return {
        projects: new Projects(query),
        tasks: new Tasks(query),
        seen: new Seen(query),
        finishes: new Finishes(query),
        templates: new ProjectTemplates(query),
        order: new ProjectOrderStore(query),
        checkouts: new Checkouts(query),
      };
    },
    apply(publication): undefined {
      const s = store.read;
      if (publication.name === "projectOrderAdmission") {
        if (retireAtRankAck) {
          index.remove(retireAtRankAck);
          retireAtRankAck = undefined;
          const result = inbox!.applyProjectOrder(publication.value);
          removedAtRankAck.resolve();
          return result;
        }
        return inbox!.applyProjectOrder(publication.value);
      }
      if (
        publication.name === "projects.materialize" ||
        publication.name === "projects.discover" ||
        publication.name === "projects.reactivate" ||
        publication.name === "projects.visit"
      ) {
        return projectMetadataAcks(s.projects)(publication);
      }
      if (
        publication.name === "inbox.observeActivity" ||
        publication.name === "projects.inactive"
      ) {
        return inboxObserverAcks(s.projects, s.tasks, s.finishes)(publication);
      }
      return undefined;
    },
  });
  const hold = Promise.withResolvers<void>(),
    submitted = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  let principal = "alice";
  let fenceSeed = false;
  try {
    await store.execute({
      name: "projects.discover",
      input: { directories: ["/saved"] },
    });
    inbox = new InboxFeature(
      store.read,
      index,
      () => principal,
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        async execute(command, lane) {
          if (
            command.name === "projectOrderAdmission" && retireOnRankFor &&
            command.input.directories.includes(retireOnRankFor.directory)
          ) {
            retireAtRankAck = retireOnRankFor.id;
            retireOnRankFor = undefined;
          }
          if (
            fenceSeed && command.name === "projectOrderAdmission" &&
            command.input.checkout
          ) {
            submitted.resolve();
            await hold.promise;
          }
          const ack = await store.execute(command, lane);
          if (
            command.name === "inbox.observeActivity" &&
            command.input.session === "v1:finish"
          ) observed.resolve();
          return ack;
        },
        diagnostic(error) {
          errors.push(error);
        },
      },
    );
    await inbox.ready();
    assert(store.read.projects.find("alice", "/saved"));
    assert(store.read.order.alias("alice", "/saved"));
    const seed = {
      directory: "/repo",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 20,
      authority: "current",
      topology: {
        repoID: "repo",
        leafDirectory: "/repo",
        canonicalRoot: "/repo",
      },
    } as const;
    fenceSeed = true;
    const work = index.projectSeeds([seed], index.defaultInstance, () => true);
    await bounded("seed rank submission", submitted.promise);
    assertEquals(store.read.checkouts.list(), []);
    assertEquals(inbox.summaries.identity.topology("/repo"), undefined);
    assertEquals(store.read.order.alias("alice", "/repo"), undefined);
    hold.resolve();
    await work;
    assertEquals(
      inbox.summaries.identity.topology("/repo")?.canonicalRoot,
      "/repo",
    );
    assertEquals(inbox.summaries.values.get("/repo")?.hasSessions, true);
    assert(store.read.order.alias("alice", "/repo"));
    assertEquals(errors, []);

    const terminal: IndexMetadata = {
      id: "v1:finish",
      directory: "/repo",
      projectID: "repo",
      title: "Finish",
      timeCreated: 1,
      timeUpdated: 20,
      status: "idle",
      archived: false,
      activity: { runID: "run", terminal: 20, outcome: "succeeded" },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    };
    index.reset([terminal]);
    await bounded("Inbox observer acknowledgement", observed.promise);
    assertEquals(store.read.finishes.token(terminal.id), 20);
    assertEquals(inbox.get().finishes[terminal.id], 20);

    const retired = {
      ...terminal,
      id: "v1:retired",
      directory: "/retired",
      projectID: "retired",
      activity: undefined,
    };
    retireOnRankFor = retired;
    index.upsertMetadata(retired);
    await bounded(
      "remove session before rank acknowledgement",
      removedAtRankAck.promise,
    );
    assertEquals(index.snapshotEntry(retired.id), undefined);
    assert(store.read.order.alias("alice", retired.directory));
    assert(inbox.summaries.values.get(retired.directory)?.hasSessions !== true);

    principal = "bob";
    await inbox.ready();
    assert(store.read.projects.find("bob", "/saved"));
    assert(store.read.order.alias("bob", "/saved"));

    const before = store.read.checkouts.list();
    await assertRejects(
      () =>
        store.execute({
          name: "projectOrderAdmission",
          input: {
            user: "alice",
            directories: ["/invalid"],
            replay: false,
            revised: [],
            evidence: { directories: [], pairs: [] },
            checkout: {
              records: before.map((row) => ({ ...row, scope: "/rejected" })),
            },
          },
        }),
      Error,
      "Missing project order directory evidence",
    );
    assertEquals(store.read.checkouts.list(), before);
  } finally {
    hold.resolve();
    await inbox?.close();
    await store.close();
  }
});
