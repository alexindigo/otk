// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  StorageAvailability,
  StorageFailure,
  type StorageStatus,
} from "../availability.ts";
import { DurableStore, type WriterPublication } from "../durable-store.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { WriterRejected, WriterUnavailable } from "../writer-transport.ts";
import type {
  FixtureCommands,
  FixtureConfig,
} from "./fixtures/durable-writer-commands.ts";

function fixtureReads(queries: StoreQueries) {
  return {
    item(label: string) {
      return queries.get("SELECT label FROM fixture_item WHERE label=?", label)
        ?.label;
    },
    badChildren() {
      return queries.all("SELECT label FROM fixture_child");
    },
    probeVisible(): boolean {
      return !!queries.get(
        "SELECT 1 FROM sqlite_schema WHERE name = 'otk_storage_probe'",
      );
    },
    tryWrite() {
      // WITH is allowed for ordinary read projections; SQLite itself rejects this write.
      return queries.all(
        "WITH x AS (SELECT 'bad' AS label) INSERT INTO fixture_item SELECT label FROM x RETURNING label",
      );
    },
    tryAttach() {
      return queries.get("ATTACH ':memory:' AS other");
    },
  };
}

type FixtureStore = DurableStore<
  FixtureCommands,
  ReturnType<typeof fixtureReads>,
  FixtureConfig
>;

function openFixture(
  statePath: string,
  control: BroadcastChannel,
  apply?: (publication: WriterPublication<FixtureCommands>) => undefined,
  availability?: StorageAvailability,
): Promise<FixtureStore> {
  return DurableStore.open<
    FixtureCommands,
    ReturnType<typeof fixtureReads>,
    FixtureConfig
  >({
    statePath,
    busyms: 0,
    workerURL: new URL("./fixtures/durable-writer-worker.ts", import.meta.url),
    config: { control: control.name },
    reads: fixtureReads,
    apply,
    availability,
  });
}

/** Inject the delivered error event into the real transport, without asking
 * Deno to report an intentionally uncaught exception to the unit runner. */
async function openFixtureWithWorkerError(
  ...args: Parameters<typeof openFixture>
) {
  const NativeWorker = globalThis.Worker;
  let worker: Worker | undefined;
  globalThis.Worker = class ObservedFixtureWorker extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      worker = this;
    }
  };
  let starting: Promise<FixtureStore>;
  try {
    starting = openFixture(...args);
  } finally {
    globalThis.Worker = NativeWorker;
  }
  const store = await starting;
  assert(worker, "capture the real writer before its start acknowledgement");
  const owner = worker;
  return {
    store,
    error: function deliverWorkerError() {
      const event = new ErrorEvent("error", {
        cancelable: true,
        message: "Fixture writer died after COMMIT",
      });
      owner.dispatchEvent(event);
      assertEquals(event.defaultPrevented, true);
    },
  };
}

function holdWitness(control: BroadcastChannel): Promise<string> {
  const gate = Promise.withResolvers<string>();
  control.addEventListener(
    "message",
    ({ data }: MessageEvent<string>) => gate.resolve(data),
    { once: true },
  );
  return gate.promise;
}

function readDurableLabel(path: string, label: string) {
  using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
  return db.prepare("SELECT label FROM fixture_item WHERE label=?").get(label)
    ?.label;
}

async function withWriterFixture(
  run: (path: string, control: BroadcastChannel) => Promise<void>,
) {
  const path = Deno.makeTempDirSync();
  const control = new BroadcastChannel(`writer-fixture:${crypto.randomUUID()}`);
  try {
    await run(path, control);
  } finally {
    control.close();
    Deno.removeSync(path, { recursive: true });
  }
}

Deno.test("durable writer publishes only after ack; reads stay pinned across an already durable commit", async function pinsUntilAcknowledged() {
  await withWriterFixture(async (path, control) => {
    const applied: unknown[] = [];
    const store = await openFixture(
      path,
      control,
      function applyAndRead(publication) {
        const { label } = publication.value;
        applied.push({
          label,
          visible: store.read.item(label),
          later: store.read.item("later"),
        });
        publication.value.label = "changed by observer";
      },
    );
    try {
      await store.execute({ name: "append", input: { label: "acknowledged" } });
      const boundary = holdWitness(control);
      const write = store.execute({
        name: "append.held",
        input: { label: "held" },
      });
      const queuedInput = { label: "later" };
      const queued = store.execute({ name: "append", input: queuedInput });
      // An assertion before release still closes the worker and rejects queued work.
      void queued.catch(() => {});
      queuedInput.label = "mutated after enqueue";
      await Promise.race([
        boundary,
        write.then(() => {
          throw new Error("Ack escaped the hold");
        }),
      ]);
      assertEquals(readDurableLabel(path, "held"), "held");
      assertEquals(readDurableLabel(path, "later"), undefined);
      assertEquals(store.read.item("held"), undefined);
      assertEquals(store.read.item("acknowledged"), "acknowledged");
      assertEquals(applied, [{
        label: "acknowledged",
        visible: "acknowledged",
        later: undefined,
      }]);
      control.postMessage("release");
      const ack = await write;
      assertEquals(ack.value.label, "held");
      assert(Number.isFinite(ack.timing.workerMs));
      assert(Number.isFinite(ack.timing.commitMs));
      assertEquals((await queued).value.label, "later");
      assertEquals(applied, [
        { label: "acknowledged", visible: "acknowledged", later: undefined },
        { label: "held", visible: "held", later: undefined },
        { label: "later", visible: "later", later: "later" },
      ]);
    } finally {
      await store.close();
    }
    const reopened = await openFixture(path, control);
    try {
      assertEquals(reopened.read.item("held"), "held");
      assertEquals(reopened.read.item("later"), "later");
    } finally {
      await reopened.close();
    }
  });
});

Deno.test("durable writer rolls back a deferred FK rejection at COMMIT without publishing", async function rollsBackFailedCommit() {
  await withWriterFixture(async (path, control) => {
    const published: string[] = [];
    const store = await openFixture(
      path,
      control,
      function collectPublication({ value }) {
        published.push(value.label);
      },
    );
    try {
      const error = await assertRejects(
        () =>
          store.execute({ name: "append.invalid", input: { label: "bad FK" } }),
        WriterRejected,
        "FOREIGN KEY constraint failed",
      );
      assert(Number.isFinite(error.timing.commitMs));
      assertEquals(store.read.item("bad FK"), undefined);
      assertEquals(readDurableLabel(path, "bad FK"), undefined);
      assertEquals(store.read.badChildren(), []);
      assertEquals(published, []);
      await store.execute({ name: "append", input: { label: "still usable" } });
      assertEquals(published, ["still usable"]);
    } finally {
      await store.close();
    }
  });
});

Deno.test("interactive command goes ahead of waiting catch-up, not ahead of a running commit", async function writerLanesRespectCommitOrder() {
  await withWriterFixture(async (path, control) => {
    const order: string[] = [];
    const store = await openFixture(
      path,
      control,
      function recordAcknowledgement(event) {
        order.push(event.value.label);
        return undefined;
      },
    );
    try {
      const firstCommit = holdWitness(control);
      const running = store.execute({
        name: "append.held",
        input: { label: "running" },
      }, "catchup");
      const background = store.execute({
        name: "append",
        input: { label: "background" },
      }, "catchup");
      const interactive = store.execute({
        name: "append",
        input: { label: "interactive" },
      });
      void Promise.all([running, background, interactive]).catch(() => {});
      await firstCommit;
      assertEquals(readDurableLabel(path, "running"), "running");
      assertEquals(readDurableLabel(path, "interactive"), undefined);
      assertEquals(order, []);
      control.postMessage("release");
      await Promise.all([running, background, interactive]);
      assertEquals(order, ["running", "interactive", "background"]);
    } finally {
      await store.close();
    }
  });
});

async function assertLostAckLeavesPinnedSnapshot(
  end: "terminate" | "error",
) {
  await withWriterFixture(async (path, control) => {
    const published: string[] = [];
    const { store, error } = await openFixtureWithWorkerError(
      path,
      control,
      function collectPublication({ value }) {
        published.push(value.label);
      },
    );
    try {
      const boundary = holdWitness(control);
      const active = assertRejects(
        () =>
          store.execute({ name: "append.held", input: { label: "ambiguous" } }),
        WriterUnavailable,
      );
      const queued = assertRejects(
        () =>
          store.execute({ name: "append", input: { label: "not dispatched" } }),
        WriterUnavailable,
      );
      assertEquals(await boundary, "committed-without-ack");
      assertEquals(readDurableLabel(path, "ambiguous"), "ambiguous");
      if (end === "error") error();
      else store.terminate();
      await Promise.all([active, queued]);
      assertEquals(store.read.item("ambiguous"), undefined);
      assertEquals(readDurableLabel(path, "not dispatched"), undefined);
      assertEquals(published, []);
      await assertRejects(
        () => store.execute({ name: "append", input: { label: "no replay" } }),
        WriterUnavailable,
      );
    } finally {
      await store.close();
    }
    const reopened = await openFixture(path, control);
    try {
      assertEquals(reopened.read.item("ambiguous"), "ambiguous");
      assertEquals(reopened.read.item("not dispatched"), undefined);
    } finally {
      await reopened.close();
    }
  });
}

Deno.test("durable writer termination never publishes or advances a lost ack", async function terminatesWithoutReplay() {
  await assertLostAckLeavesPinnedSnapshot("terminate");
});

Deno.test("durable writer error retires the owner and fences a lost ack", async function failsPendingOnWorkerError() {
  await assertLostAckLeavesPinnedSnapshot("error");
});

Deno.test("durable writer close fences late ack and joins SQLite teardown", async function joinsShutdown() {
  await withWriterFixture(async (path, control) => {
    const published: string[] = [];
    const store = await openFixture(
      path,
      control,
      function collectPublication({ value }) {
        published.push(value.label);
      },
    );
    try {
      const boundary = holdWitness(control);
      const active = assertRejects(
        () =>
          store.execute({ name: "append.held", input: { label: "closed" } }),
        WriterUnavailable,
      );
      assertEquals(await boundary, "committed-without-ack");
      const stopped = store.close();
      assertEquals(store.close(), stopped);
      await active;
      await stopped;
      assertEquals(published, []);
      assertThrows(() => store.read.item("closed"));
    } finally {
      await store.close();
    }
  });
});

Deno.test("durable WAL facade cannot execute writable queries or expose its connection", async function enforcesReadOnly() {
  await withWriterFixture(async (path, control) => {
    const store = await openFixture(path, control);
    try {
      assert(!("connection" in store.read));
      assertThrows(store.read.tryWrite, Error, "readonly");
      assertThrows(
        store.read.tryAttach,
        TypeError,
        "Expected a store read query",
      );
      assertEquals(store.read.item("bad"), undefined);
      assertEquals(readDurableLabel(path, "bad"), undefined);
    } finally {
      await store.close();
    }
  });
});

function readDurableProbeSize(path: string) {
  using db = new DatabaseSync(join(path, "otk.db"), { readOnly: true });
  return db.prepare("SELECT length(value) AS bytes FROM otk_storage_probe")
    .get()?.bytes;
}

async function setFixturePageLimit(
  control: BroadcastChannel,
  command: "limit-pages" | "restore-pages",
): Promise<void> {
  const done = holdWitness(control);
  control.postMessage(command);
  assertEquals(await done, command);
}

async function induceWriterFull(
  store: FixtureStore,
  control: BroadcastChannel,
): Promise<void> {
  await store.execute({ name: "append", input: { label: "retained" } });
  await setFixturePageLimit(control, "limit-pages");
  const failure = await assertRejects(
    () => store.execute({ name: "append.overflow", input: { label: "lost" } }),
    WriterRejected,
  );
  assert(failure.cause instanceof StorageFailure);
  assertEquals(failure.cause.problem, "full");
  assertEquals(failure.cause.operation, "statement.run");
  assertEquals(store.read.item("lost"), undefined);
}

async function assertHeldProbe(
  path: string,
  store: FixtureStore,
  boundary: Promise<string>,
  probe: Promise<unknown>,
): Promise<void> {
  assertEquals(await Promise.race([boundary, probe]), "committed-without-ack");
  assertEquals(readDurableProbeSize(path), 4096);
  assertEquals(store.read.probeVisible(), false);
  assertEquals(store.read.item("retained"), "retained");
}

Deno.test("durable recovery probe clears FULL only after its real commit is acknowledged", async function recoversOnlyAfterProbeAcknowledgement() {
  await withWriterFixture(async (path, control) => {
    const availability = new StorageAvailability();
    const order: string[] = [];
    const observed: { status: StorageStatus; probeVisible: boolean }[] = [];
    const store = await openFixture(path, control, function recordPublication({
      value,
    }) {
      order.push(value.label);
      return undefined;
    }, availability);
    const unlisten = availability.listen(function observeAvailability(status) {
      observed.push({ status, probeVisible: store.read.probeVisible() });
      if (!status.degraded) order.push("recovered");
    });
    const degraded: StorageStatus = { degraded: true, problem: "full", gap: 1 };
    try {
      await induceWriterFull(store, control);
      assertEquals(availability.status(), degraded);
      assert(
        availability.failure(join(path, "otk.db")) instanceof StorageFailure,
      );
      const failedProbe = await assertRejects(
        () => store.probe(),
        WriterRejected,
      );
      assert(failedProbe.cause instanceof StorageFailure);
      assertEquals(failedProbe.cause.problem, "full");
      assertEquals(observed, [{ status: degraded, probeVisible: false }]);
      assertEquals(store.read.item("retained"), "retained");

      await setFixturePageLimit(control, "restore-pages");
      // Restored capacity alone is not a recovery: ordinary writes are still latched.
      await assertRejects(
        () =>
          store.execute({ name: "append", input: { label: "still blocked" } }),
        WriterRejected,
      );
      const boundary = holdWitness(control);
      const probe = store.probe();
      const queued = store.execute({
        name: "append",
        input: { label: "resumed" },
      });
      const outcomes = Promise.all([probe, queued]);
      void outcomes.catch(() => {});
      await assertHeldProbe(path, store, boundary, probe);
      assertEquals(availability.status(), degraded);
      assertEquals(readDurableLabel(path, "resumed"), undefined);
      assertEquals(order, ["retained"]);

      control.postMessage("release");
      const [ack] = await outcomes;
      assertEquals(ack.value, undefined);
      assert(Number.isFinite(ack.timing.commitMs));
      assertEquals(observed, [
        { status: degraded, probeVisible: false },
        { status: { degraded: false, gap: 1 }, probeVisible: true },
      ]);
      assertEquals(order, ["retained", "recovered", "resumed"]);
      assertEquals(store.read.item("resumed"), "resumed");
    } finally {
      unlisten();
      await store.close();
    }
  });
});

Deno.test("durable recovery probe waits for an active command and precedes queued catch-up", async function queuesProbeOnTheWriterLanes() {
  await withWriterFixture(async (path, control) => {
    const availability = new StorageAvailability();
    const unrelated = new StorageFailure(
      "io",
      "digest-worker",
      "write",
      undefined,
    );
    availability.failed(unrelated);
    const store = await openFixture(path, control, undefined, availability);
    try {
      const firstCommit = holdWitness(control);
      const first = store.execute({
        name: "append.held",
        input: { label: "retained" },
      }, "catchup");
      const catchup = store.execute({
        name: "append",
        input: { label: "catch-up" },
      }, "catchup");
      const probe = store.probe();
      const outcomes = Promise.all([first, probe, catchup]);
      void outcomes.catch(() => {});

      assertEquals(
        await Promise.race([firstCommit, first]),
        "committed-without-ack",
      );
      assertEquals(store.read.item("retained"), undefined);
      assertThrows(() => readDurableProbeSize(path), Error, "no such table");
      const probeCommit = holdWitness(control);
      control.postMessage("release");
      await assertHeldProbe(path, store, probeCommit, probe);
      assertEquals(readDurableLabel(path, "catch-up"), undefined);
      control.postMessage("release");
      await outcomes;

      assertEquals(store.read.item("catch-up"), "catch-up");
      assertEquals(availability.failure("digest-worker"), unrelated);
      assertEquals(availability.status(), {
        degraded: true,
        problem: "io",
        gap: 1,
      });
    } finally {
      await store.close();
    }
  });
});

Deno.test("storage retry ticks share one writer probe through its acknowledgement", async function coalescesRecoveryTicks() {
  await withWriterFixture(async (path, control) => {
    const availability = new StorageAvailability();
    const store = await openFixture(path, control, undefined, availability);
    const recovered = Promise.withResolvers<void>();
    const unlisten = availability.listen((status) => {
      if (!status.degraded) recovered.resolve();
    });
    try {
      await induceWriterFull(store, control);
      await setFixturePageLimit(control, "restore-pages");
      const boundary = holdWitness(control);
      availability.probe();
      await assertHeldProbe(path, store, boundary, recovered.promise);
      availability.probe();
      availability.probe();
      assertEquals(availability.status().degraded, true);
      control.postMessage("release");
      await recovered.promise;
      // A duplicate queued probe would hold its own ack and block this command.
      await store.execute({ name: "append", input: { label: "available" } });
      assertEquals(store.read.item("available"), "available");
    } finally {
      unlisten();
      await store.close();
    }
  });
});

async function assertUnacknowledgedProbeCannotRecover(end: "close" | "retire") {
  await withWriterFixture(async (path, control) => {
    const availability = new StorageAvailability();
    const { store, error } = await openFixtureWithWorkerError(
      path,
      control,
      undefined,
      availability,
    );
    try {
      await induceWriterFull(store, control);
      await setFixturePageLimit(control, "restore-pages");
      const boundary = holdWitness(control);
      const probe = store.probe();
      const active = assertRejects(() => probe, WriterUnavailable);
      const queued = assertRejects(
        () => store.execute({ name: "append", input: { label: "not run" } }),
        WriterUnavailable,
      );
      await assertHeldProbe(path, store, boundary, probe);
      if (end === "close") {
        const closed = store.close();
        assertEquals(store.close(), closed);
        await closed;
        assertThrows(() => store.read.probeVisible());
      } else {
        error();
      }
      await Promise.all([active, queued]);
      assertEquals(availability.status(), {
        degraded: true,
        problem: "full",
        gap: 1,
      });
      assertEquals(readDurableLabel(path, "not run"), undefined);
      if (end === "retire") {
        assertEquals(store.read.probeVisible(), false);
        assertEquals(store.read.item("retained"), "retained");
      }
      await assertRejects(() => store.probe(), WriterUnavailable);
    } finally {
      await store.close();
    }
  });
}

Deno.test("closing with a held probe ack joins teardown without reporting recovery", async function closeFencesRecoveryProbe() {
  await assertUnacknowledgedProbeCannotRecover("close");
});

Deno.test("retiring with a held probe ack retains the pinned read snapshot and failure", async function retirementFencesRecoveryProbe() {
  await assertUnacknowledgedProbeCannotRecover("retire");
});
