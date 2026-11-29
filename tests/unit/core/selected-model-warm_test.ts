// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { ProviderReadOptions, ProviderReadPort } from "@otk/harness";
import { DirectoryCatalogs } from "@otk/harness-opencode-v1";
import type { ModelCatalog, SessionMetadata, ViewLease } from "@otk/protocol";
import { selectedModelWarmSource } from "../../../core/features/catalogs.ts";
import { IndexStore } from "../../../core/index/store.ts";

const id = "opcv1-selected";
const row = (directory: string): SessionMetadata => ({
  id,
  directory,
  projectID: "project",
  title: "Selected",
  archived: false,
  timeCreated: 0,
  timeUpdated: 0,
  status: "idle",
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
});

Deno.test("selected model warm starts before page settlement and shares one acquisition", async () => {
  const models: ModelCatalog = { providers: [], defaultState: "unknown" };
  const attempts: {
    kind: string;
    directory: string;
    options: ProviderReadOptions;
    finish(value: ModelCatalog): void;
  }[] = [];
  const catalogs = new DirectoryCatalogs({
    read(
      kind: string,
      input: { directory: string },
      options: ProviderReadOptions,
    ) {
      const result = Promise.withResolvers<ModelCatalog>();
      attempts.push({
        kind,
        directory: input.directory,
        options,
        finish: result.resolve,
      });
      return result.promise;
    },
    release() {},
  } as unknown as ProviderReadPort, { pending: 8 });
  const index = new IndexStore();
  const source = selectedModelWarmSource(
    index,
    (_, directory) => catalogs.warmModels(directory),
  );
  let view: ViewLease = {
    epoch: 1,
    selected: id,
    directory: "/not-the-native-directory",
    crumbs: [],
    rows: [],
    pageSettled: false,
  };
  const socket = source.open!(() => view, "socket", () => new Set());
  try {
    source.connection!("connected");
    socket.viewChanged!();
    index.upsert({ ...row("/unrelated"), id: "opcv1-unrelated" });
    await Promise.resolve();
    assertEquals(attempts.length, 0);

    index.upsert(row("/native"));
    await Promise.resolve();
    assertEquals(
      attempts.map((a) => [a.kind, a.directory, a.options.priority]),
      [["catalog.models", "/native", "background"]],
    );
    const first = attempts[0];
    const watch = catalogs.acquire("/native", true);
    try {
      const generation = watch.snapshot().generation;
      assertEquals(watch.snapshot().values.models?.state, "digesting");
      view = { ...view, epoch: 2, directory: "/native", pageSettled: true };
      socket.viewChanged!();
      const consumer = catalogs.demand("/native", {
        kinds: ["models"],
        intent: "consumer",
      });
      assert(first.options.warm?.aborted);
      assertEquals(first.options.signal?.aborted, false);
      first.finish(models);
      await consumer;
      assertEquals(watch.snapshot().generation, generation);
      assertEquals(watch.snapshot().values.models?.value, models);
      assertEquals(attempts.length, 1);
    } finally {
      watch.release();
    }
    assertEquals(catalogs.size, 1);

    index.upsert(row("/moved"));
    await Promise.resolve();
    assertEquals(attempts[1]?.directory, "/moved");
    index.remove(id);
    assert(attempts[1].options.signal?.aborted);
    assertEquals(catalogs.size, 0);
    // Even a native completion after removal cannot publish.
    attempts[1].finish(models);
    index.upsert(row("/moved"));
    await Promise.resolve();
    assertEquals(attempts[2]?.directory, "/moved");
    assertEquals(catalogs.peek("/moved", "models"), undefined);
    source.connection!("reconnecting");
    assert(attempts[2].options.signal?.aborted);
    source.connection!("connected");
    await Promise.resolve();
    assertEquals(attempts[3]?.directory, "/moved");
    socket.close!();
    assert(attempts[3].options.signal?.aborted);
    assertEquals(catalogs.size, 0);
    const next = source.open!(() => view, "next", () => new Set());
    try {
      next.viewChanged!();
      await Promise.resolve();
      assertEquals(attempts[4]?.directory, "/moved");
      source.close!();
      assert(attempts[4].options.signal?.aborted);
      assertEquals(catalogs.size, 0);
      index.upsert(row("/later"));
      next.viewChanged!();
      await Promise.resolve();
      assertEquals(attempts.length, 5);
    } finally {
      next.close!();
    }
  } finally {
    socket.close!();
    source.close!();
    for (const attempt of attempts) attempt.finish(models);
    await catalogs.stop();
  }
});
