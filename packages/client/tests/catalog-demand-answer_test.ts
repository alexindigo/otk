// SPDX-License-Identifier: LGPL-3.0-only
// 2.388: a request for project choices ends in a value or a failure, whatever
// happened to the catalog stream's frames.
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import {
  type CatalogChunk,
  type CatalogDemandAnswer,
  type CatalogDemandKnown,
  type CatalogDemandOutcomes,
  type CatalogPublication,
  type CatalogValues,
  createCatalogCodecs,
  type DirectoryCatalog,
  type ModelCatalog,
  type PublicFailure,
} from "@otk/protocol";
import { createDirectoryCatalogs } from "../directory-catalogs.ts";

const codecs = createCatalogCodecs();
const paths = { style: "posix", separator: "/" } as const;
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
const models = (name: string): ModelCatalog => ({
  providers: [{
    id: "p",
    name: "Provider",
    models: [{ id: name, name, variants: [], status: "active", free: false }],
  }],
  defaultState: "unknown",
});
const items = (name: string) =>
  [...codecs.models!.chunks(models(name), 100)][0];
const failure = (diagnosticID: string): PublicFailure => ({
  code: "native.unavailable",
  retry: "same-intent",
  diagnosticID,
  facts: { reason: "The provider catalog cannot be read" },
});
const digesting = (revision = 0): CatalogValues => ({
  models: { state: "digesting", revision },
  agents: { state: "digesting", revision: 0 },
});
const header = (
  revision: number,
  values: CatalogValues = digesting(revision),
  generation = "g1",
  directory = "/p",
): CatalogPublication => ({
  directory,
  instance: "host",
  generation,
  revision,
  paths,
  values,
});
const answer = (
  revision: number,
  outcomes: CatalogDemandOutcomes,
  generation = "g1",
): CatalogDemandAnswer => ({
  directory: "/p",
  instance: "host",
  generation,
  revision,
  paths,
  offered: ["models", "agents"],
  outcomes,
});
const value = (revision: number, name: string, generation = "g1") =>
  answer(
    revision,
    { models: { state: "value", items: items(name) } },
    generation,
  );
const chunk = (
  revision: number,
  name: string,
  part: Partial<
    Pick<CatalogChunk, "part" | "last" | "transfer" | "generation">
  > = {},
): CatalogChunk => ({
  t: "catalog.chunk",
  directory: "/p",
  instance: "host",
  generation: "g1",
  revision,
  transfer: `t${revision}`,
  part: 0,
  last: true,
  kind: "models",
  items: items(name),
  ...part,
} as CatalogChunk);

type DemandCall = { kinds: string[]; intent: string } & CatalogDemandKnown;
/** The first ask of a demand while the watch can deliver its value. */
const first: DemandCall = {
  kinds: ["models"],
  intent: "consumer",
  streamed: true,
};
const announced = (revision: number) =>
  answer(revision, { models: { state: "ready" } });

type Reply = CatalogDemandAnswer | null | Promise<CatalogDemandAnswer | null>;
/** A tab whose server replies to demands in order; the last reply repeats. */
function tab(o: {
  replies: (Reply | (() => Reply))[];
  watch?: (attempt: number) => Promise<DirectoryCatalog>;
  refresh?: () => Promise<void>;
  receiptFirst?: true;
}) {
  const calls: DemandCall[] = [];
  let watches = 0, refreshes = 0;
  const owner = createDirectoryCatalogs({
    codecs,
    watch: () => ({
      result: o.watch?.(++watches) ??
        (watches++, Promise.resolve(header(0))),
      release() {},
    }),
    demand: async (_directory, kinds, intent, _signal, known) => {
      const at = Math.min(calls.length, o.replies.length - 1);
      calls.push({ kinds, intent, ...known });
      const reply = o.replies[at];
      return await (typeof reply === "function" ? reply() : reply);
    },
    refresh: () => {
      refreshes++;
      return o.refresh?.() ?? Promise.resolve();
    },
    ...(o.receiptFirst ? {} : {
      supportsChoice: (kind) => kind === "models" || kind === "agents",
    }),
  });
  const lease = owner.acquire("/p");
  const view = lease.view("models");
  return {
    owner,
    lease,
    view,
    calls,
    counts: () => ({ watches, refreshes }),
    name: () => view.state.value?.providers[0]?.models[0]?.name,
    close() {
      lease.release();
      owner.stop();
    },
  };
}

Deno.test("state 1: a models value lost on the stream arrives with the demand", async () => {
  const t = tab({ replies: [value(1, "one")], receiptFirst: true });
  try {
    await t.lease.ready();
    let settled = 0;
    void t.view.settle().then(() => settled++);
    await flush();
    assertEquals(settled, 1);
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
    assertEquals(t.calls, [first]);
  } finally {
    t.close();
  }
});

Deno.test("state 2: a watch receipt that never comes doesn't hold the demand", async () => {
  const t = tab({
    replies: [value(1, "one")],
    watch: () => new Promise(() => {}),
  });
  try {
    assertEquals(t.view.state.tag, "first-loading");
    let settled = 0;
    void t.view.settle().then(() => settled++);
    await flush();
    assertEquals(settled, 1);
    assertEquals(t.name(), "one");
    assertEquals(t.view.state.tag, "ready");
    // The answer names what else is offered without inventing its value.
    assertEquals(t.lease.view("agents").state, { tag: "first-loading" });
    assertEquals(t.lease.view("commands").state, { tag: "unsupported" });
  } finally {
    t.close();
  }
});

for (
  const [name, receipt] of [
    ["another directory", header(1, digesting(1), "g1", "/other")],
    ["an older revision", header(0)],
  ] as const
) {
  Deno.test(`state 3: a watch receipt for ${name} is ignored and the answer stands`, async () => {
    const receiptCame = Promise.withResolvers<DirectoryCatalog>();
    const t = tab({
      replies: [value(1, "one")],
      watch: () => receiptCame.promise,
    });
    try {
      await t.view.settle();
      receiptCame.resolve(receipt);
      await flush();
      assertEquals(t.view.state, { tag: "ready", value: models("one") });
    } finally {
      t.close();
    }
  });
}

Deno.test("state 3: a rejected watch doesn't hide the answer, and Refresh starts another watch", async () => {
  const t = tab({
    replies: [value(1, "one"), value(2, "two")],
    watch: (attempt) =>
      attempt === 1
        ? Promise.reject(new Error("Watch refused"))
        : Promise.resolve(header(1)),
  });
  try {
    await t.view.settle();
    await flush();
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
    // Kinds nobody asked for still tell that their updates are lost.
    assertEquals(t.lease.view("agents").state.tag, "failed");
    await t.view.refresh();
    assertEquals(t.counts(), { watches: 2, refreshes: 0 });
    assertEquals(t.name(), "two");
  } finally {
    t.close();
  }
});

Deno.test("a watch lost while an answered list is being refreshed shows Retry, and Retry starts another watch", async () => {
  const receipt = Promise.withResolvers<DirectoryCatalog>();
  const t = tab({
    replies: [value(1, "one"), value(3, "two")],
    watch: (attempt) =>
      attempt === 1 ? receipt.promise : Promise.resolve(header(2)),
  });
  try {
    await t.view.settle();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(2) });
    assertEquals(t.view.state, { tag: "refreshing", value: models("one") });
    receipt.reject(new Error("Watch refused"));
    await flush();
    assertEquals(t.view.state.tag, "failed");
    assertEquals(t.name(), "one");
    await t.view.refresh();
    assertEquals(t.counts(), { watches: 2, refreshes: 0 });
    assertEquals(t.view.state, { tag: "ready", value: models("two") });
  } finally {
    t.close();
  }
});

Deno.test("state 4: a dead watch's replacement generation arrives with the demand", async () => {
  const t = tab({
    replies: [value(1, "one"), value(4, "replacement", "g2")],
  });
  try {
    await t.view.settle();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(2) });
    assertEquals(t.view.state.tag, "refreshing");
    // The watch dies here. Nothing announces the harness's new generation.
    await t.lease.ready("models");
    assertEquals(t.view.state, { tag: "ready", value: models("replacement") });
    // Frames of the retired generation can't bring the old value back.
    t.owner.receive({ t: "catalog.snapshot", catalog: header(9) });
    t.owner.receive(chunk(9, "retired"));
    assertEquals(t.view.state, { tag: "ready", value: models("replacement") });
  } finally {
    t.close();
  }
});

Deno.test("a failed demand behind a silent watch retries on a new watch", async () => {
  const t = tab({
    replies: [
      () => Promise.reject(new Error("Native read rejected")),
      value(1, "one"),
    ],
    watch: (attempt) =>
      attempt === 1 ? new Promise(() => {}) : Promise.resolve(header(0)),
  });
  try {
    await t.view.settle().catch(() => {});
    assertEquals(t.view.state.tag, "failed");
    await t.view.refresh();
    assertEquals(t.counts().watches, 2);
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
  } finally {
    t.close();
  }
});

Deno.test("a normal load takes the value from the stream and asks once", async () => {
  const reply = Promise.withResolvers<CatalogDemandAnswer>();
  const t = tab({ replies: [reply.promise] });
  try {
    const settled = t.view.settle();
    await flush();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(1) });
    t.owner.receive(chunk(1, "one"));
    // Another kind's change confirms the unchanged models at its revision.
    t.owner.receive({
      t: "catalog.snapshot",
      catalog: header(4, digesting(1)),
    });
    reply.resolve(announced(4));
    await settled;
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
    assertEquals(t.calls, [first]);
  } finally {
    t.close();
  }
});

Deno.test("a value the stream lost is asked for again, with its value", async () => {
  const second = Promise.withResolvers<CatalogDemandAnswer>();
  const t = tab({ replies: [announced(1), second.promise] });
  try {
    const settled = t.view.settle();
    await flush();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(1) });
    assertEquals(t.calls, [first, { kinds: ["models"], intent: "consumer" }]);
    assertEquals(t.view.state.tag, "first-loading");
    second.resolve(value(1, "one"));
    await settled;
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
  } finally {
    t.close();
  }
});

for (const lost of ["chunks", "header and chunks"] as const) {
  Deno.test(`an update whose ${lost} were lost after an earlier value is asked for again`, async () => {
    const t = tab({
      replies: [value(1, "one"), announced(5), value(5, "two")],
    });
    const held = { models: { generation: "g1", revision: 1 } };
    try {
      await t.view.settle();
      if (lost === "chunks") {
        t.owner.receive({ t: "catalog.snapshot", catalog: header(5) });
        await t.view.settle();
      } else {
        t.owner.reconnect?.();
        await flush();
      }
      assertEquals(t.view.state, { tag: "ready", value: models("two") });
      const again = { kinds: ["models"], intent: "consumer" };
      assertEquals(
        t.calls,
        lost === "chunks"
          ? [first, first, again]
          : [first, { ...first, held }, { ...again, held }],
      );
    } finally {
      t.close();
    }
  });
}

Deno.test("after a refused watch the first ask already brings the value", async () => {
  const t = tab({
    replies: [value(1, "one")],
    watch: () => Promise.reject(new Error("Watch refused")),
  });
  try {
    await t.lease.ready();
    await t.view.settle();
    assertEquals(t.calls, [{ kinds: ["models"], intent: "consumer" }]);
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
  } finally {
    t.close();
  }
});

for (const order of ["answer", "stream"] as const) {
  Deno.test(`the ${order} arriving first leaves the same complete value`, async () => {
    const reply = Promise.withResolvers<CatalogDemandAnswer>();
    const t = tab({ replies: [reply.promise], receiptFirst: true });
    const stream = () => {
      t.owner.receive({ t: "catalog.snapshot", catalog: header(1) });
      t.owner.receive(chunk(1, "one"));
    };
    try {
      await t.lease.ready();
      const settled = t.view.settle();
      await flush();
      if (order === "stream") stream();
      reply.resolve(value(1, "one"));
      await settled;
      const shown = t.view.state.value;
      if (order === "answer") stream();
      assertEquals(t.view.state, { tag: "ready", value: models("one") });
      assertStrictEquals(t.view.state.value, shown);
      assertEquals(t.lease.state.catalog?.revision, 1);
      assertEquals(t.lease.state.catalog?.values.models?.revision, 1);
    } finally {
      t.close();
    }
  });
}

Deno.test("an older answer never replaces a newer stream value", async () => {
  const reply = Promise.withResolvers<CatalogDemandAnswer>();
  const t = tab({ replies: [reply.promise], receiptFirst: true });
  try {
    await t.lease.ready();
    const settled = t.view.settle();
    await flush();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(5) });
    t.owner.receive(chunk(5, "newer"));
    reply.resolve(value(3, "older"));
    await settled;
    assertEquals(t.view.state, { tag: "ready", value: models("newer") });
    assertEquals(t.calls.length, 1);
  } finally {
    t.close();
  }
});

for (const before of [undefined, "g0"]) {
  for (const outcome of ["value", "ready"] as const) {
    Deno.test(`an old generation's ${outcome} answer never undoes what the stream installed since the ask, from ${before ?? "no catalog"}`, async () => {
      const reply = Promise.withResolvers<CatalogDemandAnswer>();
      const t = tab({
        replies: [reply.promise, value(2, "two", "g2")],
        watch: () =>
          before
            ? Promise.resolve(header(0, digesting(), before))
            : new Promise(() => {}),
      });
      try {
        if (before) await t.lease.ready();
        const settled = t.view.settle();
        await flush();
        t.owner.receive({
          t: "catalog.snapshot",
          catalog: header(1, digesting(1), "g2"),
        });
        reply.resolve(
          outcome === "value"
            ? value(9, "retired", "g1")
            : answer(9, { models: { state: "ready" } }, "g1"),
        );
        await settled;
        assertEquals(t.lease.state.catalog?.generation, "g2");
        assertEquals(t.view.state, { tag: "ready", value: models("two") });
        assertEquals(t.calls, [
          first,
          { kinds: ["models"], intent: "consumer" },
        ]);
        // The stream still speaks for g2.
        t.owner.receive({
          t: "catalog.snapshot",
          catalog: header(3, digesting(3), "g2"),
        });
        t.owner.receive(chunk(3, "three", { generation: "g2" }));
        assertEquals(t.view.state, { tag: "ready", value: models("three") });
      } finally {
        t.close();
      }
    });
  }
}

Deno.test("an old generation's answer asks nothing again when the stream settled the kind", async () => {
  const reply = Promise.withResolvers<CatalogDemandAnswer>();
  const t = tab({ replies: [reply.promise], receiptFirst: true });
  try {
    await t.lease.ready();
    const settled = t.view.settle();
    await flush();
    t.owner.receive({
      t: "catalog.snapshot",
      catalog: header(1, digesting(1), "g2"),
    });
    t.owner.receive(chunk(1, "two", { generation: "g2" }));
    reply.resolve(value(9, "retired", "g0"));
    await settled;
    assertEquals(t.view.state, { tag: "ready", value: models("two") });
    assertEquals(t.calls, [first]);
  } finally {
    t.close();
  }
});

/** g1 is asked for models, then the stream installs g2 without its value. */
async function retiredAsk(later: (Reply | (() => Reply))[]) {
  const request = Promise.withResolvers<CatalogDemandAnswer>();
  const t = tab({ replies: [request.promise, ...later], receiptFirst: true });
  await t.lease.ready();
  const settled = t.view.settle().catch(() => {});
  await flush();
  t.owner.receive({
    t: "catalog.snapshot",
    catalog: header(1, digesting(1), "g2"),
  });
  return {
    t,
    settled,
    reject: () => request.reject(new Error("Retired native generation")),
  };
}

Deno.test("a request its generation's replacement retired is asked again when the new value is lost", async () => {
  const { t, settled, reject } = await retiredAsk([value(1, "two", "g2")]);
  try {
    assertEquals(t.calls, [first]);
    reject();
    await flush();
    assertEquals(t.calls, [first, first]);
    assertEquals(t.view.state, { tag: "ready", value: models("two") });
    await settled;
  } finally {
    t.close();
  }
});

Deno.test("a retired request whose repeat is rejected too fails the kind, and Retry works", async () => {
  const { t, settled, reject } = await retiredAsk([
    () => Promise.reject(new Error("Native read rejected")),
    value(1, "two", "g2"),
  ]);
  try {
    reject();
    await flush();
    assertEquals(t.calls, [first, first]);
    assertEquals(t.view.state.tag, "failed");
    await settled;
    await t.view.refresh();
    assertEquals(t.calls, [first, first, first]);
    assertEquals(t.view.state, { tag: "ready", value: models("two") });
  } finally {
    t.close();
  }
});

Deno.test("a retired request asks nothing again when the stream delivered the new value", async () => {
  const { t, settled, reject } = await retiredAsk([value(9, "unasked", "g2")]);
  try {
    t.owner.receive(chunk(1, "two", { generation: "g2" }));
    reject();
    await settled;
    await flush();
    assertEquals(t.calls, [first]);
    assertEquals(t.view.state, { tag: "ready", value: models("two") });
  } finally {
    t.close();
  }
});

Deno.test("an answer brings in a new generation while the tab still shows the one it asked with", async () => {
  const t = tab({
    replies: [value(1, "one", "g1")],
    watch: () => Promise.resolve(header(0, digesting(), "g0")),
  });
  try {
    await t.lease.ready();
    await t.view.settle();
    assertEquals(t.lease.state.catalog?.generation, "g1");
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
    assertEquals(t.calls.length, 1);
  } finally {
    t.close();
  }
});

Deno.test("an answer overtaken by a newer header whose value is lost is asked for again", async () => {
  const reply = Promise.withResolvers<CatalogDemandAnswer>();
  const t = tab({
    replies: [reply.promise, value(6, "newer")],
    receiptFirst: true,
  });
  try {
    await t.lease.ready();
    const settled = t.view.settle();
    await flush();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(5) });
    reply.resolve(value(3, "older"));
    await settled;
    assertEquals(t.view.state, { tag: "ready", value: models("newer") });
    assertEquals(t.calls.length, 2);
  } finally {
    t.close();
  }
});

Deno.test("a partly received transfer is not held, and its rest can't disturb the answer", async () => {
  const t = tab({ replies: [value(1, "one")], receiptFirst: true });
  try {
    await t.lease.ready();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(1) });
    t.owner.receive(chunk(1, "one", { last: false }));
    await t.view.settle();
    assertEquals(t.calls, [first]);
    assertEquals(t.name(), "one");
    t.owner.receive(chunk(1, "one", { part: 1 }));
    await flush();
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
    assertEquals(t.counts().refreshes, 0);
  } finally {
    t.close();
  }
});

Deno.test("a failed read shows its published failure, then Retry recovers without the stream", async () => {
  const t = tab({
    replies: [
      answer(1, { models: { state: "failed", failure: failure("outage") } }),
      value(2, "one"),
    ],
    receiptFirst: true,
  });
  try {
    await t.lease.ready();
    await t.view.settle();
    const failed = t.view.state;
    assert(failed.tag === "failed");
    assertEquals(failed.cause.diagnosticID, "outage");
    // The refresh succeeds, but nothing of it reaches this tab's stream.
    await t.view.refresh();
    assertEquals(t.counts(), { watches: 1, refreshes: 1 });
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
  } finally {
    t.close();
  }
});

Deno.test("a held value is named in the demand and kept when the server confirms it", async () => {
  const t = tab({
    replies: [
      value(1, "one"),
      answer(1, { models: { state: "held" } }),
    ],
  });
  try {
    await t.view.settle();
    const shown = t.view.state.value;
    t.owner.reconnect?.();
    await flush();
    assertEquals(t.calls, [
      first,
      { ...first, held: { models: { generation: "g1", revision: 1 } } },
    ]);
    assertEquals(t.view.state.tag, "ready");
    assertStrictEquals(t.view.state.value, shown);
  } finally {
    t.close();
  }
});

for (
  const [name, unusable] of [
    ["no outcome", answer(1, {})],
    [
      "a value its codec refuses",
      answer(1, {
        models: { state: "value", items: [] },
      }),
    ],
    [
      "held for a value this tab lacks",
      answer(1, {
        models: { state: "held" },
      }),
    ],
    ["another directory", { ...value(1, "one"), directory: "/other" }],
  ] as const
) {
  Deno.test(`an answer with ${name} fails the kind and Retry asks again`, async () => {
    const t = tab({
      replies: [unusable, unusable, value(2, "one")],
      receiptFirst: true,
    });
    try {
      await t.lease.ready();
      await t.view.settle();
      assertEquals(t.view.state.tag, "failed");
      assertEquals(t.calls.length, 2, "one repeat proves nothing advanced");
      await t.view.refresh();
      assertEquals(t.view.state, { tag: "ready", value: models("one") });
    } finally {
      t.close();
    }
  });
}

Deno.test("an older server's null leaves the kind to the stream", async () => {
  const t = tab({ replies: [null] });
  try {
    let settled = false;
    const work = t.view.settle().then(() => settled = true);
    await flush();
    assertEquals(settled, false);
    t.owner.receive({ t: "catalog.snapshot", catalog: header(1) });
    t.owner.receive(chunk(1, "one"));
    await work;
    assertEquals(t.view.state, { tag: "ready", value: models("one") });
  } finally {
    t.close();
  }
});

Deno.test("a refresh after an answer still shows the held list as refreshing", async () => {
  const t = tab({ replies: [value(1, "one")], receiptFirst: true });
  try {
    await t.lease.ready();
    await t.view.settle();
    t.owner.receive({ t: "catalog.snapshot", catalog: header(2) });
    assertEquals(t.view.state, { tag: "refreshing", value: models("one") });
    t.owner.receive(chunk(2, "two"));
    assertEquals(t.view.state, { tag: "ready", value: models("two") });
  } finally {
    t.close();
  }
});

Deno.test("a refused file watch fails the files kind, and Retry starts another", async () => {
  let retained = 0;
  const file = { path: "one", canonicalPath: "/p/one", directory: false };
  const reply: CatalogDemandAnswer = {
    ...answer(1, { files: { state: "value", items: [file] } }),
    offered: ["files"],
  };
  const owner = createDirectoryCatalogs({
    codecs,
    watch: () => ({
      result: Promise.resolve(
        header(0, { files: { state: "digesting", revision: 0 } }),
      ),
      release() {},
    }),
    retainFiles: () => ({
      result: ++retained === 1
        ? Promise.reject(new Error("File watch refused"))
        : Promise.resolve(),
      release() {},
    }),
    demand: () => Promise.resolve(reply),
    refresh: () => Promise.resolve(),
  });
  const lease = owner.acquire("/p");
  const files = lease.view("files");
  try {
    lease.retainFiles!();
    await files.settle().catch(() => {});
    assertEquals(files.state.tag, "failed");
    await files.refresh();
    assertEquals(retained, 2);
    assertEquals(files.state, { tag: "ready", value: [file] });
  } finally {
    lease.release();
    owner.stop();
  }
});
