// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_PREFS,
  disclosureLayoutField,
  LAYOUT_SUPERSEDED,
  projectLayoutKey,
  type ShellLayout,
  type ShellLayoutContinuity,
  treeLayoutKey,
} from "@otk/protocol";
import {
  DurableStore,
  Prefs,
  type ReceiptKey,
  type RequestRecord,
  type StoreQueries,
  type WriterPublication,
} from "@otk/store";
import {
  initializeLayoutEpoch,
  layoutCommits,
} from "../../../core/features/layout-commits.ts";
import {
  preferencesReceipt,
  prefsOptions,
} from "../../../core/features/prefs.ts";
import type { LayoutCompletionCommands } from "../../../core/storage/layout-commands.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import type { Commands, Config } from "./fixtures/layout-writer.ts";
import { tempDir, test } from "../../support/resources.ts";

type Publication = WriterPublication<LayoutCompletionCommands>;

const continuityKey = "@otk/shell-layout-continuity";

async function assertWriterRejects(
  run: () => Promise<unknown>,
  message: string,
) {
  assertEquals(
    (await assertRejects(run, Error, message)).name,
    "WriterRejected",
  );
}

function layoutReads(queries: Pick<StoreQueries, "get">) {
  return {
    layout(): ShellLayout | undefined {
      const row = queries.get(
        "SELECT value FROM prefs WHERE key='shellLayout'",
      );
      return row && JSON.parse(String(row.value));
    },
    continuity() {
      const row = queries.get(
        "SELECT value FROM prefs WHERE key=?",
        continuityKey,
      );
      return row && JSON.parse(String(row.value));
    },
    receipt(key: ReceiptKey) {
      return queries.get(
        "SELECT * FROM request_receipts WHERE principal=? AND client_id=? AND intent_key=?",
        key.principal,
        key.client_id,
        key.intent_key,
      );
    },
  };
}

type LayoutStore = DurableStore<
  Commands,
  ReturnType<typeof layoutReads>,
  Config
>;

async function withLayoutWriter(
  use: (
    store: LayoutStore,
    publications: Publication[],
    path: string,
    channel: BroadcastChannel,
  ) => Promise<void>,
) {
  const path = await tempDir("layout-writer-");
  const channel = new BroadcastChannel(`layout-writer-${crypto.randomUUID()}`);
  const publications: Publication[] = [];
  try {
    const store: LayoutStore = await DurableStore.open<
      Commands,
      ReturnType<typeof layoutReads>,
      Config
    >({
      statePath: path,
      busyms: 0,
      config: { control: channel.name },
      workerURL: new URL("./fixtures/layout-writer.ts", import.meta.url),
      reads: layoutReads,
      apply(publication) {
        if (
          publication.name === "layout.patch" ||
          publication.name === "layout.project" ||
          publication.name === "layout.tree" ||
          publication.name === "layout.location"
        ) {
          assertEquals(
            store.read.layout(),
            publication.value.value.shellLayout,
          );
          assertEquals(
            store.read.receipt(publication.value.record),
            publication.value.record,
          );
          const continuity = publication.value.layoutCommits.continuity;
          if (Object.values(continuity ?? {}).some(Boolean)) {
            assertEquals(store.read.continuity(), continuity);
          }
          publications.push(publication);
        }
        return undefined;
      },
    });
    try {
      await use(store, publications, path, channel);
    } finally {
      await store.close();
    }
  } finally {
    channel.close();
  }
}

async function admit(
  store: {
    execute(
      command: {
        name: "requests.admit";
        input: Commands["requests.admit"]["input"];
      },
    ): Promise<unknown>;
  },
  method: string,
  intent_key: string,
  execution: RequestRecord["execution"] = "local",
) {
  const key = { principal: "user", client_id: "client", intent_key };
  const accepted_at = Date.now();
  const issuedWindow = {
    id: `window-${intent_key}`,
    expires_at: accepted_at + 300_000,
  };
  await store.execute({
    name: "requests.admit",
    input: {
      issuedWindow,
      record: {
        ...key,
        method,
        window_id: issuedWindow.id,
        fingerprint: "a".repeat(64),
        execution,
        state: "queued",
        seq: 1,
        accepted_at,
        updated_at: accepted_at,
        retention_until: accepted_at + 600_000,
        dispatched_at: null,
        owner_run: null,
        scope_session: null,
        scope_directory: null,
        scope_resource: "layout",
        progress_code: null,
        progress_completed: null,
        progress_total: null,
        receipt_kind: null,
        receipt_json: null,
        error_code: null,
        error_retry: null,
        error_field: null,
        diagnostic_id: null,
      },
    },
  });
  return { key, expectedSeq: 1 };
}

test("layout patch and receipt are durable together but not observable until ack", async function acknowledgeLayout() {
  await withLayoutWriter(async (store, publications, path, channel) => {
    const completion = await admit(store, "layout.patch", "held");
    const witness = Promise.withResolvers<string>();
    channel.addEventListener("message", ({ data }) => witness.resolve(data), {
      once: true,
    });
    const params = { leftCollapsed: true };
    const write = store.execute({
      name: "layout.patch",
      input: { ...completion, params },
    });
    params.leftCollapsed = false;
    assertEquals(
      await Promise.race([witness.promise, write.then(() => "escaped")]),
      "committed-without-ack",
    );
    using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
    const durable = layoutReads({
      get: (sql, ...args) => db.prepare(sql).get(...args),
    });
    assertEquals(durable.layout()?.leftCollapsed, true);
    assertEquals(durable.receipt(completion.key)?.state, "succeeded");
    const continuity = durable.continuity();
    assertEquals(typeof continuity?.leftCollapsed?.token, "string");
    assertEquals(continuity?.leftCollapsed?.request, {
      clientID: "client",
      key: "held",
    });
    assertEquals(continuity?.rightCollapsed, null);
    assertEquals(continuity?.rightView, null);
    assertEquals(store.read.layout(), undefined);
    assertEquals(store.read.continuity(), undefined);
    assertEquals(store.read.receipt(completion.key)?.state, "queued");
    assertEquals(publications, []);

    channel.postMessage("release");
    const { value } = await write;
    assertEquals(value.layoutCommits.continuity, continuity);
    assertEquals(value.layoutCommits.fields.leftCollapsed, {
      order: 1,
      request: { clientID: "client", key: "held" },
    });
    assertEquals(
      preferencesReceipt(prefsOptions).restore(value.record),
      value.value,
    );
    assertEquals(publications.map((publication) => publication.value), [value]);
    value.value.shellLayout.leftCollapsed = false;
    assertEquals(publications[0].value.value.shellLayout.leftCollapsed, true);
    assertEquals(store.read.layout()?.leftCollapsed, true);
  });
});

test("the application worker shares a layout epoch and revisions across command families", async function shareApplicationLayoutRevision() {
  const statePath = await tempDir("application-layout-");
  const layoutEpoch = "serving-layout-epoch";
  const store = await openApplicationDurableStore({
    statePath,
    busyms: 0,
    layoutEpoch,
    reads: layoutReads,
  });
  let lastContinuity: ShellLayoutContinuity | undefined;
  try {
    assertEquals(store.read.continuity(), undefined);
    const first = await admit(store, "layout.patch", "first-guarded");
    const { value: before } = await store.execute({
      name: "layout.patch",
      input: {
        ...first,
        params: {
          rightCollapsed: true,
          expectedLayout: { epoch: layoutEpoch, order: 0 },
        },
      },
    });
    assertEquals(before.layoutCommits.epoch, layoutEpoch);
    const overwrite = await admit(store, "prefs.set", "whole-layout");
    const { value: next } = await store.execute({
      name: "prefs.completeSet",
      input: {
        ...overwrite,
        keyName: "shellLayout",
        value: { ...before.value.shellLayout, rightCollapsed: false },
      },
    });
    assertEquals(next.layoutCommits.fields.rightCollapsed, {
      order: 2,
      request: { clientID: "client", key: "whole-layout" },
    });
    assertEquals(next.layoutCommits.continuity?.rightCollapsed?.request, {
      clientID: "client",
      key: "whole-layout",
    });
    assertEquals(
      typeof next.layoutCommits.continuity?.leftCollapsed?.token,
      "string",
    );
    assertEquals(
      typeof next.layoutCommits.continuity?.rightView?.token,
      "string",
    );
    const guarded = await admit(store, "layout.patch", "guarded-again");
    const toggle = (order: number) =>
      store.execute({
        name: "layout.patch",
        input: {
          ...guarded,
          params: {
            rightCollapsed: true,
            expectedLayout: { epoch: layoutEpoch, order },
          },
        },
      });
    await assertWriterRejects(() => toggle(1), LAYOUT_SUPERSEDED);
    assertEquals(store.read.layout()?.rightCollapsed, false);
    assertEquals(store.read.receipt(guarded.key)?.state, "queued");
    const { value: final } = await toggle(2);
    assertEquals(final.layoutCommits.fields.rightCollapsed?.order, 3);
    assertEquals(store.read.layout()?.rightCollapsed, true);
    lastContinuity = final.layoutCommits.continuity;
    assertEquals(
      lastContinuity?.leftCollapsed,
      next.layoutCommits.continuity?.leftCollapsed,
    );
    assertEquals(
      lastContinuity?.rightView,
      next.layoutCommits.continuity?.rightView,
    );
  } finally {
    await store.close();
  }

  const reopened = await openApplicationDurableStore({
    statePath,
    busyms: 0,
    layoutEpoch: "reopened-layout-epoch",
    reads(queries) {
      const prefs = new Prefs(queries, prefsOptions);
      initializeLayoutEpoch(prefs, "reopened-layout-epoch");
      return { ...layoutReads(queries), prefs };
    },
  });
  try {
    assertEquals(reopened.read.prefs.get().shellLayout.rightCollapsed, true);
    assertEquals(layoutCommits(reopened.read.prefs), {
      epoch: "reopened-layout-epoch",
      fields: {},
      continuity: lastContinuity,
    });
    const sameValue = await admit(reopened, "layout.patch", "same-value");
    const { value } = await reopened.execute({
      name: "layout.patch",
      input: {
        ...sameValue,
        params: {
          rightCollapsed: true,
          expectedLayout: { epoch: "reopened-layout-epoch", order: 0 },
        },
      },
    });
    assertEquals(value.layoutCommits.continuity?.rightCollapsed?.request, {
      clientID: "client",
      key: "same-value",
    });
    assertNotEquals(
      value.layoutCommits.continuity?.rightCollapsed?.token,
      lastContinuity?.rightCollapsed?.token,
    );
    assertEquals(
      value.layoutCommits.continuity?.leftCollapsed,
      lastContinuity?.leftCollapsed,
    );
    assertEquals(
      value.layoutCommits.continuity?.rightView,
      lastContinuity?.rightView,
    );
  } finally {
    await reopened.close();
  }
});

test("layout worker merges keyed intents and rejects stale or foreign field revisions", async function mergeGuardedLayout() {
  await withLayoutWriter(async (store, publications) => {
    const project = { sidecarId: "sidecar", directory: "/project" };
    const other = { ...project, sidecarId: "other" };
    const tree = { sidecarId: "sidecar", kind: "task", id: "first" } as const;
    const sibling = { ...tree, id: "second" };
    const seed = await admit(store, "layout.patch", "seed");
    const { value: first } = await store.execute({
      name: "layout.patch",
      input: { ...seed, params: { leftWidth: 300 } },
    });
    const fresh = { epoch: first.layoutCommits.epoch, order: 0 };
    const cases = [
      {
        name: "layout.project",
        input: {
          ...await admit(store, "layout.project", "collapse-project"),
          params: { ...project, collapsed: true, expectedLayout: fresh },
        },
      },
      {
        name: "layout.project",
        input: {
          ...await admit(store, "layout.project", "second-project"),
          params: { ...other, collapsed: true, expectedLayout: fresh },
        },
      },
      {
        name: "layout.tree",
        input: {
          ...await admit(store, "layout.tree", "collapse-tree"),
          params: { ...tree, collapsed: true, expectedLayout: fresh },
        },
      },
      {
        name: "layout.tree",
        input: {
          ...await admit(store, "layout.tree", "sibling-tree"),
          params: { ...sibling, collapsed: true, expectedLayout: fresh },
        },
      },
      {
        name: "layout.location",
        input: {
          ...await admit(store, "layout.location", "first-location"),
          params: { ...project, sessionID: "ocpv1-first" },
        },
      },
      {
        name: "layout.location",
        input: {
          ...await admit(store, "layout.location", "second-location"),
          params: { ...other, sessionID: "ocpv1-second" },
        },
      },
    ] as const;
    for (const command of cases) {
      const { value } = await store.execute(command);
      assertEquals(
        preferencesReceipt(prefsOptions).restore(value.record),
        value.value,
      );
    }
    const rejectProject = await admit(store, "layout.project", "stale-project");
    const rejectTree = await admit(store, "layout.tree", "foreign-tree");
    const settledBeforeRejection = store.read.layout();
    await assertWriterRejects(
      () =>
        store.execute({
          name: "layout.project",
          input: {
            ...rejectProject,
            params: { ...project, collapsed: false, expectedLayout: fresh },
          },
        }),
      LAYOUT_SUPERSEDED,
    );
    await assertWriterRejects(
      () =>
        store.execute({
          name: "layout.tree",
          input: {
            ...rejectTree,
            params: {
              ...tree,
              collapsed: false,
              expectedLayout: { epoch: "retired", order: 3 },
            },
          },
        }),
      LAYOUT_SUPERSEDED,
    );
    assertEquals(store.read.layout(), settledBeforeRejection);
    assertEquals(store.read.receipt(rejectProject.key)?.state, "queued");
    assertEquals(store.read.receipt(rejectTree.key)?.state, "queued");
    assertEquals(publications.length, 7);

    const expandTree = await admit(store, "layout.tree", "expand-tree");
    const removeLocation = await admit(
      store,
      "layout.location",
      "forget-location",
    );
    const { value: expanded } = await store.execute({
      name: "layout.tree",
      input: {
        ...expandTree,
        params: {
          ...tree,
          collapsed: false,
          expectedLayout: { ...fresh, order: 3 },
        },
      },
    });
    const { value: final } = await store.execute({
      name: "layout.location",
      input: { ...removeLocation, params: project },
    });
    assertEquals(final.value.shellLayout, {
      ...DEFAULT_PREFS.shellLayout,
      leftWidth: 300,
      projectCollapsed: {
        [projectLayoutKey(project)]: true,
        [projectLayoutKey(other)]: true,
      },
      treeCollapsed: { [treeLayoutKey(sibling)]: true },
      projectLocations: [{ ...other, sessionID: "ocpv1-second" }],
    });
    assertEquals(final.layoutCommits, expanded.layoutCommits);
    assertEquals(final.layoutCommits.fields[disclosureLayoutField(tree)], {
      order: 5,
      request: { clientID: "client", key: "expand-tree" },
    });
  });
});

test("layout rollback leaves prefs, receipt CAS and field revision unchanged on validation, receipt, or COMMIT failure", async function rollbackLayoutCompletion() {
  await withLayoutWriter(async (store, publications, path) => {
    const initial = await admit(store, "layout.patch", "initial");
    const { value: before } = await store.execute({
      name: "layout.patch",
      input: { ...initial, params: { rightCollapsed: true } },
    });
    const expectedLayout = { epoch: before.layoutCommits.epoch, order: 1 };
    const params = { rightCollapsed: false, expectedLayout };
    const correct = await admit(store, "layout.patch", "correct");
    const wrongMethod = await admit(store, "layout.tree", "wrong-method");
    const wrongExecution = await admit(
      store,
      "layout.patch",
      "wrong-execution",
      "native",
    );
    const failedCommit = await admit(store, "layout.patch", "fail-commit");
    const patch = (input: LayoutCompletionCommands["layout.patch"]["input"]) =>
      store.execute({ name: "layout.patch", input });
    await assertWriterRejects(
      () => patch({ ...correct, params: { ...params, leftWidth: 300 } }),
      "Expected one guarded layout field",
    );
    await assertWriterRejects(
      () =>
        patch({
          ...correct,
          params: { rightCollapsed: false, leftWidth: 100 },
        }),
      "Invalid preference key or value",
    );
    await assertWriterRejects(
      () => patch({ ...correct, expectedSeq: 2, params }),
      "Request sequence conflict",
    );
    await assertWriterRejects(
      () => patch({ ...wrongMethod, params }),
      "Receipt does not match layout command",
    );
    await assertWriterRejects(
      () => patch({ ...wrongExecution, params }),
      "Receipt does not match layout command",
    );
    await assertWriterRejects(
      () => patch({ ...failedCommit, params }),
      "FOREIGN KEY",
    );
    assertEquals(store.read.layout(), before.value.shellLayout);
    assertEquals(store.read.continuity(), before.layoutCommits.continuity);
    using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
    const reopened = layoutReads({
      get: (sql, ...args) => db.prepare(sql).get(...args),
    });
    assertEquals(reopened.continuity(), before.layoutCommits.continuity);
    assertEquals(reopened.layout(), before.value.shellLayout);
    for (
      const pending of [correct, wrongMethod, wrongExecution, failedCommit]
    ) {
      const row = store.read.receipt(pending.key);
      assertEquals([row?.state, row?.seq, row?.receipt_json], [
        "queued",
        1,
        null,
      ]);
    }
    assertEquals(publications.length, 1);
    const { value } = await patch({ ...correct, params });
    assertEquals(value.value.shellLayout.rightCollapsed, false);
    assertEquals(value.layoutCommits.fields.rightCollapsed?.order, 2);
    await assertWriterRejects(
      () => patch({ ...correct, params: { rightCollapsed: true } }),
      "Request sequence conflict",
    );
    await assertWriterRejects(
      () => patch({ ...failedCommit, params }),
      LAYOUT_SUPERSEDED,
    );
    assertEquals(publications.length, 2);
  });
});
