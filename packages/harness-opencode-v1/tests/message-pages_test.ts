// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { OpencodeV1Adapter } from "../adapter.ts";
import { cfg } from "../../../tests/support/config.ts";
import { Transcript } from "../transcript.ts";
import { Messages } from "../messages.ts";
import { Client } from "../client.ts";
import { mapMessage, mapPart, mapSession } from "../map.ts";
import type { Session } from "../types.ts";
import type { PrefetchPage } from "../message-prefetch.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import { bounded } from "../../../tests/support/resources.ts";
import type { ContextMessage, SessionErrorState } from "@otk/protocol";
import { sessionErrorMessage } from "@otk/protocol";

Deno.test("V1 recent head seeks past its consumed native key when retained rows displace native bodies", async () => {
  const settings = cfg(), id = "opcv1-s";
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "Recent head",
    time: { created: 1, updated: 100 },
    revert: { messageID: "m060" },
  };
  const native = Array.from({ length: 70 }, (_, n) => ({
    info: {
      id: `m${String(n + 1).padStart(3, "0")}`,
      sessionID: "s",
      role: "user" as const,
      agent: "build",
      model: { providerID: "fake", modelID: "scripted" },
      time: { created: n + 1 },
    },
    parts: [],
  }));
  const local: ContextMessage[] = Array.from({ length: 5 }, (_, n) => ({
    id: `retained-${n}`,
    sessionID: id,
    role: "context",
    time: { created: 55.5 + n },
    parts: [],
  }));
  const reader = new Messages(
    new Client(settings.harness),
    () => raw.directory,
  );
  const pages: [number, string | undefined][] = [];
  reader.page = (_id, limit, before) => {
    pages.push([limit, before]);
    const end = before
      ? native.findIndex(({ info }) =>
        reader.cursor(info.id, info.time.created) === before
      )
      : native.length;
    const start = Math.max(0, end - limit);
    return Promise.resolve({
      items: native.slice(start, end),
      next: start ? reader.cursor(native[start].info.id, start + 1) : undefined,
    });
  };
  const transcript = new Transcript({
    publication: testPublication(settings.messages),
    reader,
    raw: () => Promise.resolve(raw),
    info: (raw) => Promise.resolve(mapSession(raw)),
    summaries: () => ({}),
    decorate: (message) => message,
    metadata: () => Promise.resolve({ boundaries: [], cutoffCreated: 60 }),
    retained: (_id, upper, limit) =>
      local.filter((m) => !upper || m.time.created < upper.created).slice(
        -limit,
      ),
  });
  try {
    const head = await transcript.page(
      id,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    const expected = [
      ...native.slice(0, 59).map(({ info }) => ({
        id: info.id,
        time: info.time,
      })),
      ...local.filter((m) => m.time.created < 60),
    ]
      .sort((a, b) => a.time.created - b.time.created).map((m) => m.id);
    assertEquals(head.items.map((m) => m.id), expected.slice(-40));
    assertEquals(pages, [[40, reader.cursor("m060", 60)]]);
    const older = await transcript.page(id, head.older!);
    assertEquals(older.items.map((m) => m.id), expected.slice(-50, -40));
    assertEquals(pages[1], [10, reader.cursor("m025", 25)]);
    const legacy = await transcript.page(id);
    assertEquals(legacy.items.map((m) => m.id), expected.slice(-10));
    assertEquals(pages[2], [10, reader.cursor("m060", 60)]);
  } finally {
    transcript.release();
  }
});

Deno.test("V1 warm point and page metadata borrow current errors without reacquiring cached native info", async () => {
  const settings = cfg();
  const publication = testPublication(settings.messages);
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const reader = new Messages(
    new Client(
      settings.harness,
      () => Promise.reject(new Error("Unexpected native read")),
    ),
    () => "/p",
  );
  reader.page = () => Promise.resolve({ items: [] });
  let state: SessionErrorState = { revision: 0, observations: [] },
    infoReads = 0;
  const transcript = new Transcript({
    publication,
    reader,
    raw: () => Promise.resolve(raw),
    info: (raw) => {
      infoReads++;
      return Promise.resolve({
        ...mapSession(raw),
        errorState: state,
        error: sessionErrorMessage(state),
      });
    },
    ...{ errorState: () => state },
    decorate: (message) => message,
    summaries: () => ({}),
  });
  try {
    assertEquals((await transcript.page("opcv1-s")).session?.errorState, state);
    state = {
      revision: 1,
      currentRequestID: "request",
      observations: [{
        id: "rejected",
        source: "http",
        requestID: "request",
        message: "Rejected prompt",
      }],
    };
    assertEquals((await transcript.page("opcv1-s")).session?.errorState, state);
    assertEquals(
      (await transcript.page("opcv1-s")).session?.error,
      "Rejected prompt",
    );
    assertEquals(infoReads, 1);
    assertEquals((await transcript.session("opcv1-s")).errorState, state);
    state = { revision: 2, observations: [] };
    const cleared = (await transcript.page("opcv1-s")).session;
    assertEquals(cleared?.errorState, state);
    assertEquals(cleared?.error, undefined);
    assertEquals(
      infoReads,
      2,
      "Point refresh keeps its existing native metadata acquisition",
    );
    assertEquals(
      (await transcript.snapshot("opcv1-s")).session?.errorState,
      undefined,
    );
  } finally {
    transcript.release();
  }
});

for (
  const change of ["text", "reasoning", "remove", "tool", "restart"] as const
) {
  Deno.test(`V1 terminal page capture admits ${change} only through its owning authority`, async () => {
    const settings = cfg(), id = "opcv1-s";
    const held = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const publication = testPublication(settings.messages);
    const { replay } = publication;
    const raw: Session = {
      id: "s",
      directory: "/p",
      projectID: "p",
      title: "S",
      time: { created: 1, updated: 2 },
    };
    const info = {
      id: "m",
      sessionID: "s",
      role: "assistant" as const,
      parentID: "u",
      agent: "build",
      providerID: "p",
      modelID: "m",
      time: { created: 1, completed: 2 },
      finish: "stop",
    };
    const transcript = new Transcript({
      publication,
      reader: new Messages(
        new Client(settings.harness, () =>
          Promise.resolve(Response.json([{
            info,
            parts: [
              { id: "text", type: "text", text: "Final text." },
              {
                id: "reasoning",
                type: "reasoning",
                text: "Final reasoning.",
                time: { start: 1, end: 2 },
              },
            ],
          }]))),
        () => "/p",
      ),
      raw: () => Promise.resolve(raw),
      info: async (value) => {
        entered.resolve();
        await held.promise;
        return mapSession(value);
      },
      decorate: (message) => message,
      summaries: () => ({}),
    });
    const pending = transcript.page(id);
    await entered.promise;
    if (change === "remove") {
      replay.publish(id, { op: "part.remove", messageID: "m", partID: "text" });
    } else if (change === "tool") {
      replay.publish(id, {
        op: "part.upsert",
        messageID: "m",
        part: mapPart({
          id: "tool",
          sessionID: "s",
          messageID: "m",
          type: "tool",
          tool: "read",
          callID: "c",
          state: {
            status: "completed",
            input: { filePath: "a" },
            time: { start: 1, end: 2 },
          },
        }),
      });
    } else {
      if (change === "restart") {
        replay.publish(id, {
          op: "message.upsert",
          restart: true,
          message: mapMessage({
            ...info,
            time: { created: 3 },
            finish: undefined,
          }, []),
        });
      }
      const part = mapPart({
        id: change === "reasoning" ? "reasoning" : "text",
        sessionID: "s",
        messageID: "m",
        type: change === "reasoning" ? "reasoning" : "text",
        text: "Stale stream.",
        time: { start: 1 },
      });
      if (part.kind === "text" || part.kind === "reasoning") {
        part.stream = publication.replacement(id, 13);
      }
      replay.publish(id, { op: "part.upsert", messageID: "m", part });
    }
    held.resolve();
    const page = await pending, message = page.items[0];
    if (change === "remove") {
      assertEquals(message.parts.some((p) => p.id === "text"), false);
    } else if (change === "tool") {
      assertEquals(message.parts.some((p) => p.id === "tool"), true);
    } else {
      const part = message.parts.find((p) =>
        p.id === (change === "reasoning" ? "reasoning" : "text")
      );
      assertEquals(
        part && "stream" in part ? part.stream !== undefined : false,
        change === "restart",
      );
      assertEquals(
        JSON.stringify(part).includes("Stale stream."),
        change === "restart",
      );
    }
  });
}

for (const update of ["body", "selection"] as const) {
  Deno.test(`V1 cached prompt ${update} catchup retains worker selection authority`, async () => {
    const settings = cfg(), id = "opcv1-s";
    const publication = testPublication(settings.messages);
    const { replay } = publication;
    const raw: Session = {
      id: "s",
      directory: "/p",
      projectID: "p",
      title: "S",
      time: { created: 1, updated: 1 },
    };
    const info = {
      id: "anchor",
      sessionID: "s",
      role: "user" as const,
      agent: "plan",
      model: { providerID: "fake", modelID: "old" },
      time: { created: 1 },
    };
    const row = {
      info,
      parts: [{
        id: "text",
        messageID: "anchor",
        sessionID: "s",
        type: "text",
        text: "Original prompt",
        synthetic: false,
      }],
    };
    let selected = "build", bodies = 0, metadata = 0, armed = false;
    const selection = () => ({
      id: "anchor",
      agent: selected,
      model: { provider: "fake", model: "current" },
      variant: "high",
    });
    const reader = new Messages(
      new Client(
        settings.harness,
        () => Promise.reject(new Error("Unexpected HTTP")),
      ),
      () => "/p",
    );
    reader.page = () => {
      bodies++;
      return Promise.resolve({ items: [row], next: "older" });
    };
    const transcript = new Transcript({
      publication,
      reader,
      policy: settings.messages,
      raw: () => Promise.resolve(raw),
      info: (value) => Promise.resolve(mapSession(value)),
      decorate: (message, native) => {
        if (armed && native.info.id === "anchor") {
          armed = false;
          replay.publish(id, {
            op: "message.upsert",
            message: mapMessage(info, [{
              ...row.parts[0],
              text: "Refreshed prompt",
            }]),
          });
        }
        return message;
      },
      summaries: () => ({}),
      metadata: () => {
        metadata++;
        return Promise.resolve({ boundaries: [], prompt: selection() });
      },
      prefetch: () =>
        Promise.resolve({
          page: { items: [row] },
          metadata: { boundaries: [], prompt: selection() },
        }),
    });
    try {
      const first = await transcript.page(id);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      if (update === "selection") selected = "review";
      armed = true;
      let published: import("@otk/protocol").MessagePage | undefined;
      const page = await transcript.page(
        id,
        first.older!,
        undefined,
        (value) => published = structuredClone(value),
      );
      assertEquals(page.prompt, selection());
      assertEquals(
        published?.prompt,
        selection(),
        "body publication already carries the read-owned worker selection",
      );
      assertEquals(
        JSON.stringify(page.items[0].parts).includes("Refreshed prompt"),
        true,
      );
      assertEquals(
        [bodies, metadata],
        [1, 2],
        "only invalidated scalar metadata is reacquired",
      );
    } finally {
      transcript.release();
    }
  });
}

Deno.test("@load @messages standalone demanded miss joins canceled speculative I/O settlement", async () => {
  const settings = cfg();
  settings.digest.idlems = 1;
  settings.catalogs.concurrency = 1;
  const started = Promise.withResolvers<void>(),
    aborted = Promise.withResolvers<void>(),
    settle = Promise.withResolvers<void>();
  let reads = 0, active = 0, maximum = 0;
  const adapter = new OpencodeV1Adapter(
    settings,
    testPublication(settings.messages),
    async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/session/s") {
        return Response.json({
          id: "s",
          directory: "/p",
          projectID: "p",
          title: "S",
          time: { created: 1, updated: 1 },
        });
      }
      if (!url.pathname.endsWith("/message")) return Response.json([]);
      const read = ++reads;
      maximum = Math.max(maximum, ++active);
      try {
        if (read === 2) {
          started.resolve();
          init!.signal!.addEventListener("abort", () => aborted.resolve(), {
            once: true,
          });
          await settle.promise;
          init!.signal!.throwIfAborted();
        }
        return Response.json([{
          info: {
            id: read === 1 ? "new" : "old",
            sessionID: "s",
            role: "user",
            time: { created: 1 },
          },
          parts: [{
            id: "p",
            sessionID: "s",
            messageID: read === 1 ? "new" : "old",
            type: "text",
            text: "Real prompt",
          }],
        }], { headers: read === 1 ? { "x-next-cursor": "older" } : {} });
      } finally {
        active--;
      }
    },
  );
  try {
    const first = await adapter.core.listMessages("opcv1-s", {});
    await started.promise;
    const demanded = adapter.core.listMessages("opcv1-s", {
      before: first.older!,
    });
    await aborted.promise;
    assertEquals(
      reads,
      2,
      "essential demand cannot reuse the permission before actual settlement",
    );
    settle.resolve();
    assertEquals((await demanded).items[0].id, "old");
    assertEquals(reads, 3);
    assertEquals(maximum, 1);
  } finally {
    settle.resolve();
    await adapter.core.stop();
  }
});

Deno.test("@load @messages standalone successor prefetch waits for idle and serves a native-free hit", async () => {
  const f = fixture();
  f.settings.digest.idlems = 25;
  try {
    const first = await f.adapter.core.listMessages("opcv1-s", {});
    assertEquals(
      f.reads.filter((url) => url.pathname.endsWith("/message")).length,
      1,
      "proxy demand precedes idle speculation",
    );
    await waitFor(
      () => f.reads.filter((url) => url.pathname.endsWith("/message")).length,
      (n) => n === 2,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = f.reads.length;
    const next = await f.adapter.core.listMessages("opcv1-s", {
      before: first.older!,
    });
    assertEquals(next.items.length, 10);
    // Encoded volatile payloads omit absent optional properties, as the wire does.
    assertEquals(
      JSON.parse(JSON.stringify(next.prompt)),
      JSON.parse(JSON.stringify(first.prompt)),
    );
    assertEquals(next.older, null);
    assertEquals(f.reads.length, before);
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("@load @messages prefetched bodies and scalar metadata reuse current replay clocks and mutations fence late completion", async () => {
  const settings = cfg();
  const publication = testPublication(settings.messages);
  const { replay } = publication;
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const row = (id: string) => ({
    info: { id, sessionID: "s", role: "user" as const, time: { created: 1 } },
    parts: [],
  });
  let bodies = 0, metadata = 0, speculative = 0;
  let held: ReturnType<typeof Promise.withResolvers<PrefetchPage>> | undefined;
  const reader = new Messages(
    new Client(
      settings.harness,
      () => Promise.reject(new Error("unexpected HTTP")),
    ),
    () => "/p",
  );
  reader.page = (_id, _limit, before) => {
    bodies++;
    return Promise.resolve(
      before ? { items: [row("old")] } : { items: [row("new")], next: "older" },
    );
  };
  const value: PrefetchPage = {
    page: { items: [row("cached")] },
    metadata: { boundaries: [], prompt: { id: "new" } },
  };
  const transcript = new Transcript({
    publication,
    reader,
    policy: settings.messages,
    raw: () => Promise.resolve(raw),
    info: (raw) => Promise.resolve(mapSession(raw)),
    decorate: (m) => m,
    summaries: () => ({}),
    metadata: () => {
      metadata++;
      return Promise.resolve({ boundaries: [], prompt: { id: "new" } });
    },
    prefetch: () => {
      speculative++;
      return held?.promise ?? Promise.resolve(value);
    },
  });
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  try {
    const first = await transcript.page("opcv1-s");
    await flush();
    assertEquals(speculative, 1);
    replay.publish("opcv1-s", { op: "message.remove", messageID: "unrelated" });
    const current = replay.clock("opcv1-s");
    const hit = await transcript.page("opcv1-s", first.older!);
    assertEquals(hit.items.map((m) => m.id), ["cached"]);
    assertEquals([bodies, metadata], [1, 1]);
    assertEquals(hit.from, current);
    assertEquals(hit.clock, current);
    transcript.changed("opcv1-s");
    await transcript.page("opcv1-s", first.older!);
    assertEquals([bodies, metadata], [2, 2]);
    // A retired in-flight speculative result cannot repopulate the cache.
    held = Promise.withResolvers<PrefetchPage>();
    const newest = await transcript.page("opcv1-s");
    transcript.changed("opcv1-s");
    held.resolve(value);
    await flush();
    await transcript.page("opcv1-s", newest.older!);
    assertEquals([bodies, metadata], [4, 4]);
    held = undefined;
    await transcript.page("opcv1-s");
    await flush();
    transcript.observe({ ...raw, title: "Changed" });
    await transcript.page("opcv1-s", first.older!);
    assertEquals(
      bodies,
      6,
      "session metadata changes retire prefetched scalar authority",
    );
  } finally {
    transcript.release();
  }
});

Deno.test("@load @messages native page publishes atomic bodies and completes before held coverage without another native read", async () => {
  const settings = cfg(), held = Promise.withResolvers<void>();
  const edges: string[] = [];
  let coverage: Promise<void> | undefined;
  let reads = 0;
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const published = Promise.withResolvers<
    import("@otk/protocol").MessagePage
  >();
  const transcript = new Transcript({
    publication: testPublication(settings.messages),
    reader: new Messages(
      new Client(settings.harness, () => {
        reads++;
        return Promise.resolve(
          Response.json([{
            info: {
              id: "m",
              sessionID: "s",
              role: "user",
              time: { created: 1 },
            },
            parts: [],
          }]),
        );
      }),
      () => "/p",
    ),
    raw: () => Promise.resolve(raw),
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
    summaries: () => ({}),
    metadata: () => Promise.resolve({ prompt: { id: "m" }, boundaries: [] }),
    requestCoverage: (id, priority, boundary) => {
      assertEquals([id, priority, boundary], [
        "opcv1-s",
        "background",
        { messageID: "m", created: 1 },
      ]);
      edges.push("coverage-requested");
      return coverage = held.promise.then(() => {
        edges.push("coverage-settled");
      });
    },
  });
  const result = transcript.page(
    "opcv1-s",
    undefined,
    undefined,
    (page) => {
      edges.push("body");
      published.resolve(page);
    },
  )
    .then((page) => {
      edges.push("terminal");
      return page;
    });
  try {
    const [page, terminal] = await bounded(
      "native body publication and read-owned terminal page",
      Promise.all([published.promise, result]),
    );
    assertEquals(page.items.map((item) => item.id), ["m"]);
    assertEquals(reads, 1);
    assertEquals(terminal.prompt?.id, "m");
    assertEquals(edges, ["body", "coverage-requested", "terminal"]);
    held.resolve();
    await coverage;
    assertEquals(edges, [
      "body",
      "coverage-requested",
      "terminal",
      "coverage-settled",
    ]);
    assertEquals(reads, 1);
  } finally {
    held.resolve();
    await result;
    await coverage;
  }
});

function fixture() {
  const reads: URL[] = [];
  let cutoff: string | undefined;
  const native = "ZXhhY3QrcGFkZGluZw==";
  const settings = cfg();
  settings.harness.db = "/nonexistent-otk-message-pages.db";
  const fetcher: typeof fetch = (input) => {
    const url = new URL(String(input));
    reads.push(url);
    if (url.pathname === "/session/s") {
      return Promise.resolve(Response.json({
        id: "s",
        directory: "/project",
        projectID: "p",
        title: "Session",
        time: { created: 1, updated: 1 },
        ...(cutoff ? { revert: { messageID: cutoff } } : {}),
      }));
    }
    if (url.pathname === "/agent") return Promise.resolve(Response.json([]));
    if (url.pathname === "/session/s/message/m10") {
      if (url.searchParams.get("directory") !== "/project") {
        return Promise.resolve(new Response("wrong instance", { status: 404 }));
      }
      return Promise.resolve(
        Response.json({
          info: {
            id: "m10",
            sessionID: "s",
            role: "user",
            time: { created: 10 },
          },
          parts: [{
            id: "p10",
            sessionID: "s",
            messageID: "m10",
            type: "text",
            text: "Real prompt",
          }],
        }),
      );
    }
    if (url.pathname === "/session/s/message") {
      const older = url.searchParams.has("before");
      return Promise.resolve(Response.json(
        Array.from({ length: 10 }, (_, i) => ({
          info: {
            id: `m${String(i + (older ? 0 : 10)).padStart(2, "0")}`,
            sessionID: "s",
            role: "user",
            time: { created: i + (older ? 0 : 10) },
          },
          parts: [{
            id: `p${i}`,
            sessionID: "s",
            messageID: `m${String(i + (older ? 0 : 10)).padStart(2, "0")}`,
            type: "text",
            text: "Real prompt",
          }],
        })),
        { headers: older ? {} : { "x-next-cursor": native } },
      ));
    }
    throw new Error(`Unexpected native read ${url}`);
  };
  const adapter = new OpencodeV1Adapter(
    settings,
    testPublication(settings.messages),
    fetcher,
  );
  return {
    adapter,
    settings,
    reads,
    native,
    cutoff(value?: string) {
      cutoff = value;
    },
  };
}

Deno.test("transcript pages retain exact native continuation and reuse initial session metadata", async () => {
  const f = fixture();
  const page = await f.adapter.core.listMessages("opcv1-s", {});
  assertEquals(page.items.length, 10);
  assertEquals(page.session.id, "opcv1-s");
  assertEquals(page.clock.epoch, page.from.epoch);
  const firstReads =
    f.reads.filter((url) => url.pathname === "/session/s").length;
  const older = await f.adapter.core.listMessages("opcv1-s", {
    before: page.older!,
  });
  assertEquals(older.items.length, 10);
  assertEquals(older.prompt?.id, page.prompt?.id);
  assertEquals(
    older.older,
    null,
    "exact-multiple terminal pages use cursor, not length",
  );
  assertEquals(
    f.reads.filter((url) => url.pathname === "/session/s").length,
    firstReads,
  );
  assertEquals(
    f.reads.filter((url) => /\/message\//.test(url.pathname)).length,
    0,
  );
  const collections = f.reads.filter((url) =>
    url.pathname.endsWith("/message")
  );
  assertEquals(collections.map((url) => url.searchParams.get("limit")), [
    "10",
    "10",
  ]);
  assertEquals(collections[1].searchParams.get("before"), f.native);
  await f.adapter.core.stop();
});

Deno.test("transcript cursors reject malformed, foreign-session and retired-epoch tokens before I/O", async () => {
  const f = fixture();
  const page = await f.adapter.core.listMessages("opcv1-s", {});
  // Settle the independent initial directory read before counting invalid-cursor I/O.
  await f.adapter.capabilities.agents!.listAgents("opcv1-s");
  let count = f.reads.length;
  for (const before of ["m10", "x".repeat(4097)]) {
    await assertRejects(() =>
      f.adapter.core.listMessages("opcv1-s", { before })
    );
    assertEquals(f.reads.length, count);
  }
  await assertRejects(() =>
    f.adapter.core.listMessages("opcv1-other", { before: page.older! })
  );
  assertEquals(f.reads.length, count);
  f.adapter.core.subscriptions("opcv1-s", 0);
  count = f.reads.length;
  await assertRejects(() =>
    f.adapter.core.listMessages("opcv1-s", { before: page.older! })
  );
  assertEquals(f.reads.length, count);
  await f.adapter.core.stop();
});

Deno.test("rollback boundary resolution uses the authoritative page directory and returns only the visible history", async () => {
  const f = fixture();
  f.cutoff("m10");
  const page = await f.adapter.core.listMessages("opcv1-s", {});
  assertEquals(page.items.length, 10);
  assertEquals(page.items.every((message) => message.id < "m10"), true);
  assertEquals(page.prompt?.id, "m09");
  assertEquals(page.session.revert?.boundaryID, "m10");
  assertEquals(
    f.reads.filter((url) => url.pathname === "/session/s/message/m10").length,
    1,
  );
  await f.adapter.core.stop();
});

Deno.test("retained archive pages include staged V1 history without moving live prompt or cursor authority", async () => {
  const f = fixture();
  f.cutoff("m10");
  try {
    const live = await f.adapter.core.listMessages("opcv1-s", {});
    f.reads.length = 0;
    const saved = await f.adapter.core.snapshotMessages!("opcv1-s", {});
    assertEquals(
      saved.items.map((m) => m.id),
      Array.from({ length: 10 }, (_, i) => `m${i + 10}`),
    );
    assertEquals(saved.prompt, undefined);
    const older = await f.adapter.core.snapshotMessages!("opcv1-s", {
      before: saved.older!,
    });
    assertEquals(
      older.items.map((m) => m.id),
      Array.from({ length: 10 }, (_, i) => `m0${i}`),
    );
    assertEquals(older.older, null);
    assertEquals(
      f.reads.filter((url) => url.pathname.endsWith("/message")).every((url) =>
        url.searchParams.get("limit") === "10"
      ),
      true,
    );
    await assertRejects(() =>
      f.adapter.core.listMessages("opcv1-s", { before: saved.older! })
    );
    const current = await f.adapter.core.listMessages("opcv1-s", {});
    assertEquals(current.items, live.items);
    assertEquals(current.prompt, live.prompt);
    const controller = new AbortController();
    controller.abort();
    await assertRejects(() =>
      f.adapter.core.snapshotMessages!("opcv1-s", {}, controller.signal)
    );
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("V1 single-body history skips cold revert reconstruction", async () => {
  const f = fixture();
  f.cutoff("m11");
  try {
    const reply = await f.adapter.core.snapshotMessages!("opcv1-s", {
      scope: { messageIDs: ["m10"], bodyOnly: true },
    });
    assertEquals(reply.items.map((item) => item.id), ["m10"]);
    assertEquals(f.reads.map((url) => url.pathname), [
      "/session/s",
      "/session/s/message/m10",
    ]);
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("concurrent initial viewers share one raw session read and one caller cannot cancel another", async () => {
  const settings = cfg();
  const held = Promise.withResolvers<Session>();
  let rawReads = 0;
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const transcript = new Transcript({
    publication: testPublication(settings.messages),
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => {
      rawReads++;
      return held.promise;
    },
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
    summaries: () => ({}),
  });
  const abort = new AbortController();
  const first = transcript.page("opcv1-s", undefined, abort.signal).catch((
    error,
  ) => error);
  const second = transcript.page("opcv1-s");
  abort.abort();
  held.resolve(raw);
  assertEquals((await first).name, "AbortError");
  assertEquals((await second).session.id, "opcv1-s");
  assertEquals(rawReads, 1);
});

Deno.test("a rollback observed while initial session metadata is held retires that page authority", async () => {
  const settings = cfg(), held = Promise.withResolvers<Session>();
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const transcript = new Transcript({
    publication: testPublication(settings.messages),
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => held.promise,
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
    summaries: () => ({}),
  });
  const reading = transcript.page("opcv1-s");
  transcript.observe({ ...raw, revert: { messageID: "cutoff" } });
  held.resolve(raw);
  await assertRejects(() => reading);
});

Deno.test("ordinary observations during initial metadata acquisition preserve page authority and current metadata", async () => {
  const settings = cfg(), held = Promise.withResolvers<Session>();
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const publication = testPublication(settings.messages);
  let reads = 0;
  const transcript = new Transcript({
    publication,
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => {
      reads++;
      return held.promise;
    },
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
    summaries: () => ({}),
  });
  const reading = transcript.page("opcv1-s");
  transcript.observe({
    ...raw,
    title: "Renamed",
    time: { created: 1, updated: 2 },
  });
  held.resolve(raw);
  const page = await reading;
  assertEquals(page.session.title, "Renamed");
  assertEquals(page.clock.epoch, page.from.epoch);
  assertEquals(page.version, { generation: 0, revision: 0 });
  assertEquals(reads, 1);
});

Deno.test("cold session observations do not become a second native session index", async () => {
  const settings = cfg();
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  let rawReads = 0;
  const transcript = new Transcript({
    publication: testPublication(settings.messages),
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => {
      rawReads++;
      return Promise.resolve(raw);
    },
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
    summaries: () => ({}),
  });
  transcript.observe(raw);
  await transcript.page("opcv1-s");
  assertEquals(
    rawReads,
    1,
    "cold observations cannot seed cached content authority",
  );
});

Deno.test("an independent session lookup joins newer rollback authority instead of reinstalling stale metadata", async () => {
  const settings = cfg(), held = Promise.withResolvers<Session>();
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  let reads = 0;
  const transcript = new Transcript({
    publication: testPublication(settings.messages),
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => ++reads === 1 ? Promise.resolve(raw) : held.promise,
    info: (value) =>
      Promise.resolve({
        ...mapSession(value),
        revert: value.revert &&
          {
            boundaryID: value.revert.messageID,
            messageIDs: [value.revert.messageID],
            files: [],
          },
      }),
    decorate: (message) => message,
    summaries: () => ({}),
  });
  await transcript.page("opcv1-s");
  const reading = transcript.session("opcv1-s");
  transcript.observe({ ...raw, revert: { messageID: "cutoff" } });
  held.resolve(raw);
  assertEquals((await reading).revert?.boundaryID, "cutoff");
});

Deno.test("native transcript authority versions change for rollback/restore and producer resets, never ordinary metadata or demand release", async () => {
  const settings = cfg();
  const publication = testPublication(settings.messages);
  const { replay } = publication;
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const invalidations: unknown[] = [];
  const transcript = new Transcript({
    publication,
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => Promise.resolve(raw),
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
    summaries: () => ({}),
    invalidated: (value) => invalidations.push(value),
  });
  const first = await transcript.page("opcv1-s");
  transcript.observe({
    ...raw,
    title: "Renamed",
    time: { created: 1, updated: 2 },
  });
  assertEquals(invalidations, []);
  assertEquals(replay.version("opcv1-s"), first.version);
  const reverted = { ...raw, revert: { messageID: "cutoff" } };
  transcript.observe(reverted);
  transcript.observe(reverted);
  assertEquals(invalidations, [{
    sessionID: "opcv1-s",
    version: { generation: 0, revision: 1 },
  }]);
  assertEquals(replay.version("opcv1-other"), first.version);
  transcript.observe(raw);
  assertEquals(invalidations.at(-1), {
    sessionID: "opcv1-s",
    version: { generation: 0, revision: 2 },
  });
  transcript.release("opcv1-s");
  assertEquals(invalidations.length, 2);
  assertEquals(replay.version("opcv1-s"), { generation: 0, revision: 2 });
  transcript.invalidate();
  assertEquals(invalidations.at(-1), {
    version: { generation: 1, revision: 0 },
  });
  assertEquals(replay.version("opcv1-other"), { generation: 1, revision: 0 });
});
