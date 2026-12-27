// SPDX-License-Identifier: LGPL-3.0-only
// 2.388: the server's side of a demand that returns its outcome.
import { assert, assertEquals, assertThrows } from "@std/assert";
import { type Harness, HarnessError } from "@otk/harness";
import {
  type CatalogDemandAnswer,
  type CatalogDemandOutcome,
  createCatalogCodecs,
  type DirectoryCatalog,
  type ModelCatalog,
  type PublicFailure,
  type RequestEvent,
  type RequestRef,
} from "@otk/protocol";
import { OtkDb, Requests, requestsMigrations } from "@otk/store";
import {
  catalogDemandAnswer,
  catalogDemandOutcome,
  catalogHeldKinds,
  registerCatalogs,
} from "../../../core/features/catalogs.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";

const marker = "catalog-value-that-must-stay-in-memory";
const models: ModelCatalog = {
  providers: [{
    id: "p",
    name: marker,
    models: ["a", "b", "c"].map((id) => ({
      id,
      name: id,
      variants: [],
      status: "active" as const,
      free: false,
    })),
  }],
  defaultState: "unknown",
};
const outage: PublicFailure = {
  code: "native.unavailable",
  retry: "same-intent",
  diagnosticID: "outage",
};
const catalog = (): DirectoryCatalog => ({
  directory: "/p",
  generation: "g",
  revision: 7,
  paths: { style: "posix", separator: "/" },
  values: {
    models: { state: "ready", revision: 3, value: models },
    agents: { state: "unavailable", revision: 6, failure: outage },
    commands: { state: "digesting", revision: 0 },
  },
});

Deno.test("catalogDemandOutcome answers held, value or failed from what the client holds", () => {
  const encoded = [{ kind: "catalog", defaultState: "unknown" }] as const;
  const outcome = (models?: { generation: string; revision: number }) =>
    catalogDemandOutcome(
      catalog(),
      "models",
      models ? { held: { models } } : {},
      () => [...encoded],
    );
  const value: CatalogDemandOutcome<"models"> = {
    state: "value",
    items: [...encoded],
  };
  assertEquals(outcome({ generation: "g", revision: 7 }), { state: "held" });
  assertEquals(outcome(), value);
  assertEquals(outcome({ generation: "g", revision: 6 }), value);
  assertEquals(outcome({ generation: "old", revision: 7 }), value);

  const unread = () => {
    throw new Error("This outcome carries no value");
  };
  // A watch leaves out values, never a failure.
  const current = { streamed: true } as const;
  assertEquals(catalogDemandOutcome(catalog(), "models", current, unread), {
    state: "ready",
  });
  assertEquals(
    catalogDemandOutcome(catalog(), "models", {
      ...current,
      held: { models: { generation: "g", revision: 7 } },
    }, unread),
    { state: "held" },
  );
  assertEquals(catalogDemandOutcome(catalog(), "agents", current, unread), {
    state: "failed",
    failure: outage,
  });
  assertEquals(catalogDemandOutcome(catalog(), "commands", current, unread), {
    state: "failed",
  });
  assertEquals(
    catalogDemandOutcome(catalog(), "skills", current, unread),
    undefined,
  );
});

Deno.test("catalogDemandAnswer carries complete values through the kinds' codecs", () => {
  const codecs = createCatalogCodecs();
  // One row per chunk: the answer still carries every row.
  const answer = catalogDemandAnswer(
    catalog(),
    "host",
    ["models", "agents", "skills"],
    {},
    codecs,
    1,
  );
  assertEquals({ ...answer, outcomes: undefined }, {
    directory: "/p",
    instance: "host",
    generation: "g",
    revision: 7,
    paths: { style: "posix", separator: "/" },
    offered: ["models", "agents", "commands"],
    outcomes: undefined,
  });
  assertEquals(Object.keys(answer.outcomes), ["models", "agents"]);
  const sent = answer.outcomes.models;
  assert(sent?.state === "value");
  const builder = codecs.models!.create();
  builder.append(JSON.parse(JSON.stringify(sent.items)));
  assertEquals(builder.finish(), models);
});

Deno.test("catalogHeldKinds accepts what older clients omit and rejects malformed input", () => {
  assertEquals(catalogHeldKinds(undefined), {});
  assertEquals(
    catalogHeldKinds({ models: { generation: "g", revision: 2, extra: 1 } }),
    { models: { generation: "g", revision: 2 } },
  );
  for (
    const value of [
      null,
      [],
      "models",
      { models: null },
      { models: { generation: "g" } },
      { models: { generation: 1, revision: 1 } },
      { models: { generation: "g", revision: 1.5 } },
    ]
  ) {
    assertThrows(() => catalogHeldKinds(value), HarnessError);
  }
});

async function served(
  catalogs: NonNullable<Harness["capabilities"]["catalogs"]>,
) {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  const backend = { capabilities: { catalogs } } as unknown as Harness;
  const rpc = new RpcRegistry(backend, db);
  registerCatalogs(rpc, backend, createCatalogCodecs(), 100);
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts: new Requests(db),
    policy: cfg().requests,
  });
  await coordinator.start();
  const events: RequestEvent[] = [];
  const recipient = {
    send: (event: RequestEvent) => {
      events.push(event);
    },
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  return {
    db,
    async demand(known: Record<string, unknown> = {}) {
      const ref: RequestRef = {
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        id: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      await coordinator.accept("local", {
        t: "request",
        ref,
        method: "catalogs.demand",
        params: {
          directory: "/p",
          kinds: ["models"],
          intent: "consumer",
          ...known,
        },
      }, recipient);
      await coordinator.idle();
      const event = events.at(-1);
      assert(event?.t === "request.result" && event.outcome.ok);
      return event.outcome.result as CatalogDemandAnswer | null;
    },
    async close() {
      await coordinator.stop();
      await db.close();
    },
  };
}

test("catalogs.demand returns the value, then only confirms what the client holds", async () => {
  const s = await served({
    watch: () => Promise.reject(new Error("The answer needs no stream")),
    demand: () => Promise.reject(new Error("The answer replaces demand")),
    answer: () => Promise.resolve(catalog()),
    refresh: () => Promise.resolve(),
  });
  try {
    const first = await s.demand();
    assertEquals(first?.outcomes.models?.state, "value");
    const { generation, revision } = first!;
    const second = await s.demand({
      held: { models: { generation, revision } },
    });
    assertEquals(second?.outcomes, { models: { state: "held" } });
    const third = await s.demand({ streamed: true });
    assertEquals(third?.outcomes, { models: { state: "ready" } });
  } finally {
    await s.close();
  }
});

test("catalogs.demand answers null for a port that only publishes", async () => {
  let demands = 0;
  const s = await served({
    watch: () => Promise.reject(new Error("Unexpected watch")),
    demand: () => {
      demands++;
      return Promise.resolve();
    },
    refresh: () => Promise.resolve(),
  });
  try {
    assertEquals(await s.demand(), null);
    assertEquals(demands, 1);
  } finally {
    await s.close();
  }
});

test("a demanded value is never stored durably with its request", async () => {
  const s = await served({
    watch: () => Promise.reject(new Error("Unexpected watch")),
    demand: () => Promise.reject(new Error("Unexpected demand")),
    answer: () => Promise.resolve(catalog()),
    refresh: () => Promise.resolve(),
  });
  try {
    assert(JSON.stringify(await s.demand()).includes(marker));
    const tables = s.db.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type='table'",
    ).all() as { name: string }[];
    assert(tables.some(({ name }) => name === "request_receipts"));
    for (const { name } of tables) {
      const rows = s.db.connection.prepare(`SELECT * FROM "${name}"`).all();
      assertEquals(JSON.stringify(rows).includes(marker), false, name);
    }
  } finally {
    await s.close();
  }
});
