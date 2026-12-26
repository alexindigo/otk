// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  Finishes,
  finishesMigrations,
  Frecency,
  frecencyMigrations,
  OtkDb,
  programsMigrations,
  ProgramStore,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  promptLedgerMigrations,
  Requests,
  requestsMigrations,
  Seen,
  seenMigrations,
  signingMigrations,
  SigningStore,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import type {
  RequestEvent,
  RpcMethod,
  RpcParams,
  RpcResult,
} from "@otk/protocol";
import {
  frecencyOptions,
  IndexStore,
  registerFrecency,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { SigningHolder } from "../../../core/features/signing-holder.ts";
import { ProgramContainerRuntime } from "../../../core/features/program-container-runtime.ts";
import { SigningPeers } from "../../../core/peers/pool.ts";
import { WebSocketPeerTransport } from "../../../core/peers/websocket.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";

async function bookkeepingFixture(existing: ReadonlySet<string>) {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    programsMigrations,
    signingMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    requestsMigrations,
    promptLedgerMigrations,
    frecencyMigrations,
  ], { busyms: 5000 });
  let now = 100;
  let identityCalls = 0;
  const signing = new SigningStore(db);
  const holder = new SigningHolder(signing, () => Promise.resolve([]));
  const stores = {
    projects: new Projects(db, () => ++now),
    programs: new ProgramStore(db, signing),
    signing: holder,
    signingPeers: new SigningPeers(signing, new WebSocketPeerTransport(), {
      id: holder.id,
      label: "Bookkeeping fixture",
      offers: () => [],
      refresh: () => holder.refresh(),
      sign: (key, data, flags) => holder.sign(key, data, flags),
    }),
    tasks: new Tasks(db),
    seen: new Seen(db, () => ++now),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const harness = {
    core: {
      getSession: (id: string) =>
        existing.has(id)
          ? Promise.resolve({ id, directory: "/p" })
          : Promise.reject(new Error(`missing ${id}`)),
      identities: (ids: readonly string[]) => {
        identityCalls++;
        return Promise.resolve(
          ids.filter((id) => existing.has(id)).map((id) => ({
            id,
            directory: "/p",
          })),
        );
      },
    },
    capabilities: {},
  } as unknown as Harness;
  const registry = new RpcRegistry(harness, db);
  const container = new ProgramContainerRuntime("fixture-debian", []);
  const inbox = new InboxFeature(
    stores,
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    container,
  );
  inbox.register(registry);
  const frecency = new Frecency(db, frecencyOptions);
  registerFrecency(registry, harness, frecency);
  const receipts = new Requests(db);
  const makeCoordinator = () =>
    new RequestCoordinator({
      registry,
      receipts,
      policy: cfg().requests,
    });
  return {
    db,
    stores,
    inbox,
    frecency,
    receipts,
    makeCoordinator,
    identityCalls: () => identityCalls,
    resetIdentityCalls: () => {
      identityCalls = 0;
    },
  };
}

test("2.322: sessions.opened, sessions.seen, and frecency.bump succeed idempotently on vanished sessions without failed receipts", async () => {
  const live = "tstv1-live";
  const vanished = "tstv1-vanished";
  const f = await bookkeepingFixture(new Set([live]));
  let coordinator = f.makeCoordinator();
  const lease = new AbortController();
  const events: RequestEvent[] = [];
  const recipient = {
    lease: { id: "conn-1", signal: lease.signal, defer() {} },
    send: (frame: RequestEvent) => {
      events.push(frame);
    },
  };
  await coordinator.start();
  const clientID = crypto.randomUUID();
  const window = coordinator.window();

  async function execute<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
  ) {
    events.length = 0;
    const key = crypto.randomUUID();
    const ref = {
      clientID,
      window: window.id,
      key,
      id: crypto.randomUUID(),
    };
    await coordinator.accept("local", {
      t: "request",
      ref,
      method,
      params,
    }, recipient);
    await coordinator.idle();
    const result = events.at(-1);
    assert(
      result?.t === "request.result",
      `${method} expected request.result, got ${JSON.stringify(events)}`,
    );
    return {
      ref,
      outcome: result.outcome,
      receipt: f.receipts.get({
        principal: "local",
        client_id: clientID,
        intent_key: key,
      }),
    };
  }

  try {
    // 1. sessions.opened(opened: false) clears persisted opened mark without
    //    calling ctx.sessionDirectory(sessionID) and stores a succeeded receipt.
    f.stores.seen.setOpened("local", vanished, true);
    assertEquals(
      f.stores.seen.tokens().some((t) => t.session === vanished && t.opened),
      true,
    );
    f.resetIdentityCalls();
    const closed = await execute("sessions.opened", {
      sessionID: vanished,
      opened: false,
    });
    assertEquals(closed.outcome, { ok: true, result: false });
    assertEquals(closed.receipt?.state, "succeeded");
    assertEquals(
      f.identityCalls(),
      0,
      "closing sessions.opened(false) must not query native sessionDirectory",
    );
    assertEquals(
      f.stores.seen.tokens().some((t) => t.session === vanished && t.opened),
      false,
      "closing sessions.opened(false) must clear the opened mark",
    );

    // 2. sessions.opened(opened: true) on a vanished session returns false
    //    cleanly without marking it opened or persisting a failed receipt.
    const opened = await execute("sessions.opened", {
      sessionID: vanished,
      opened: true,
    });
    assertEquals(opened.outcome, { ok: true, result: false });
    assertEquals(opened.receipt?.state, "succeeded");
    assertEquals(
      f.stores.seen.tokens().some((t) => t.session === vanished && t.opened),
      false,
    );

    // 3. sessions.seen on a vanished session (both normal and stale-runID path)
    //    succeeds idempotently with 0 and persists no failed receipt.
    const seen = await execute("sessions.seen", {
      sessionID: vanished,
      terminal: 0,
    });
    assertEquals(seen.outcome, { ok: true, result: 0 });
    assertEquals(seen.receipt?.state, "succeeded");

    const seenStaleRun = await execute("sessions.seen", {
      sessionID: vanished,
      terminal: 5,
      runID: "run-gone",
    });
    assertEquals(seenStaleRun.outcome, { ok: true, result: 0 });
    assertEquals(seenStaleRun.receipt?.state, "succeeded");

    // 4. frecency.bump on a vanished session succeeds idempotently with null,
    //    writes no frecency row, and replays cleanly after restart.
    const bumped = await execute("frecency.bump", {
      sessionID: vanished,
      path: "src/missing.ts",
    });
    assertEquals(bumped.outcome, { ok: true, result: null });
    assertEquals(bumped.receipt?.state, "succeeded");
    assertEquals(f.frecency.list("/p"), []);

    await coordinator.stop();
    coordinator = f.makeCoordinator();
    await coordinator.start();
    events.length = 0;
    await coordinator.accept("local", {
      t: "request.resume",
      items: [{ ref: { ...bumped.ref, id: crypto.randomUUID() }, after: 0 }],
    }, recipient);
    await coordinator.idle();
    const replayed = events.at(-1);
    assert(replayed?.t === "request.result" && replayed.outcome.ok);
    assertEquals(replayed.outcome.result as RpcResult<"frecency.bump">, null);

    // 5. Positive control: sessions.seen on an existing session with an
    //    unpublished terminal token still rejects as params error.
    const badTerminal = await execute("sessions.seen", {
      sessionID: live,
      terminal: 99,
    });
    assertEquals(badTerminal.outcome.ok, false);
    if (!badTerminal.outcome.ok) {
      assertEquals(badTerminal.outcome.error.code, "request.params");
    }
  } finally {
    await coordinator.stop();
    f.inbox.close();
    await f.db.close();
  }
});
