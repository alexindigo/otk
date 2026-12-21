// SPDX-License-Identifier: LGPL-3.0-only
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { registration } from "../registration.ts";
import { cfg } from "../../../tests/support/config.ts";
import { Transcript } from "../transcript.ts";
import { Messages } from "../messages.ts";
import { Client } from "../client.ts";
import { mapSession } from "../map.ts";
import { mapMessage, mapPart } from "./hosted-transcript.ts";
import type { Session } from "../types.ts";
import type { PrefetchPage } from "../message-prefetch.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import { sessionErrorMessage } from "../errors.ts";
import type { HostedMessagePage } from "../../../tests/support/hosted-registration.ts";
import type { SessionFailureFact, SessionID } from "@otk/contract";
import { hostedNativePages } from "./hosted-native-pages.ts";
import { createReportBridge } from "../../../core/reports/bridge.ts";
import { sessionReadFact } from "../report-facts.ts";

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
  let state: SessionFailureFact = { revision: 0, observations: [] },
    infoReads = 0;
  const transcript = new Transcript({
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
  });
  const { core } = hostedNativePages(transcript, settings, publication);
  try {
    assertEquals(
      (await core.listMessages("opcv1-s", {})).session?.errorState,
      state,
    );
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
    assertEquals(
      (await core.listMessages("opcv1-s", {})).session?.errorState,
      state,
    );
    assertEquals(
      (await core.listMessages("opcv1-s", {})).session?.error,
      "Rejected prompt",
    );
    assertEquals(infoReads, 1);
    assertEquals((await transcript.session("opcv1-s")).errorState, state);
    state = { revision: 2, observations: [] };
    const cleared = (await core.listMessages("opcv1-s", {})).session;
    assertEquals(cleared?.errorState, state);
    assertEquals(cleared?.error, undefined);
    assertEquals(
      infoReads,
      2,
      "Point refresh keeps its existing native metadata acquisition",
    );
    assertEquals(
      (await core.snapshotMessages!("opcv1-s", {})).session?.errorState,
      undefined,
    );
  } finally {
    transcript.release();
    await core.stop();
  }
});

for (
  const change of ["text", "reasoning", "remove", "tool", "restart"] as const
) {
  Deno.test(`V1 terminal page capture admits ${change} only through its owning authority`, async () => {
    const settings = cfg(), id = "opcv1-s" as SessionID;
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
    });
    const host = hostedNativePages(transcript, settings, publication);
    await host.start(id);
    const pending = host.core.listMessages(id, {});
    try {
      await Promise.race([entered.promise, pending]);
      if (change === "remove") {
        replay.publish(id, {
          op: "part.remove",
          messageID: "m",
          partID: "text",
        });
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
    } finally {
      held.resolve();
      await pending.catch(function failed() {});
      transcript.release();
      await host.core.stop();
    }
  });
}

for (const update of ["body", "selection"] as const) {
  Deno.test(`V1 cached prompt ${update} catchup retains worker selection authority`, async () => {
    const settings = cfg(), id = "opcv1-s" as SessionID;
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
      reader,
      policy: settings.messages,
      raw: () => Promise.resolve(raw),
      info: (value) => Promise.resolve(mapSession(value)),
      decorate: (message, native) => {
        if (armed && native.info.id === "anchor") {
          armed = false;
          transcript.changed(id);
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
    const host = hostedNativePages(transcript, settings, publication);
    await host.start(id);
    try {
      const first = await host.core.listMessages(id, {});
      for (let i = 0; i < 5; i++) await Promise.resolve();
      if (update === "selection") selected = "review";
      armed = true;
      let published: HostedMessagePage | undefined;
      const page = await host.core.listMessages(id, {
        before: first.older!,
        publish: (value) => published = structuredClone(value),
      });
      assertEquals(page.prompt, selection());
      assertEquals(
        published?.prompt,
        { ...selection(), agent: "build" },
        "body publication retains last-good worker selection until coverage settles",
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
      await host.core.stop();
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
  const declared = registration(
    settings,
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
  const adapter = hostedRegistration(declared, settings.messages);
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
  const f = hostedFixture();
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
    reader,
    policy: settings.messages,
    raw: () => Promise.resolve(raw),
    info: (raw) => Promise.resolve(mapSession(raw)),
    decorate: (m) => m,
    metadata: () => {
      metadata++;
      return Promise.resolve({ boundaries: [], prompt: { id: "new" } });
    },
    prefetch: () => {
      speculative++;
      return held?.promise ?? Promise.resolve(value);
    },
  });
  const { core } = hostedNativePages(transcript, settings, publication);
  function page(before?: string) {
    return core.listMessages("opcv1-s", { before });
  }
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  try {
    const first = await page();
    await flush();
    assertEquals(speculative, 1);
    replay.publish("opcv1-s", { op: "message.remove", messageID: "unrelated" });
    const current = replay.clock("opcv1-s");
    const hit = await page(first.older!);
    assertEquals(hit.items.map((m) => m.id), ["cached"]);
    assertEquals([bodies, metadata], [1, 1]);
    assertEquals(hit.from, current);
    assertEquals(hit.clock, current);
    transcript.changed("opcv1-s");
    await page(first.older!);
    assertEquals([bodies, metadata], [2, 2]);
    // A retired in-flight speculative result cannot repopulate the cache.
    held = Promise.withResolvers<PrefetchPage>();
    const newest = await page();
    transcript.changed("opcv1-s");
    held.resolve(value);
    await flush();
    await page(newest.older!);
    assertEquals([bodies, metadata], [4, 4]);
    held = undefined;
    await page();
    await flush();
    transcript.observe({ ...raw, title: "Changed" });
    await page(first.older!);
    assertEquals(
      bodies,
      6,
      "session metadata changes retire prefetched scalar authority",
    );
  } finally {
    transcript.release();
    await core.stop();
  }
});

Deno.test("@load @messages native page publishes atomic bodies before held metadata without another native read", async () => {
  const settings = cfg(), held = Promise.withResolvers<void>();
  let reads = 0;
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const published = Promise.withResolvers<
    HostedMessagePage
  >();
  const transcript = new Transcript({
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
    metadata: async () => {
      await held.promise;
      return { prompt: { id: "m" }, boundaries: [] };
    },
  });
  const { core } = hostedNativePages(
    transcript,
    settings,
    testPublication(settings.messages),
  );
  let settled = false;
  const result = core.listMessages("opcv1-s", { publish: published.resolve })
    .then((page) => {
      settled = true;
      return page;
    });
  try {
    const page = await Promise.race([published.promise, result]);
    assertEquals(page.items.map((item) => item.id), ["m"]);
    assertEquals(settled, false);
    assertEquals(reads, 1);
    held.resolve();
    assertEquals((await result).prompt?.id, "m");
    assertEquals(reads, 1);
  } finally {
    held.resolve();
    await result;
    transcript.release();
    await core.stop();
  }
});

function fixtureData() {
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
  return {
    settings,
    fetcher,
    reads,
    native,
    cutoff(value?: string) {
      cutoff = value;
    },
  };
}

function hostedFixture() {
  const { settings, fetcher, ...data } = fixtureData();
  const adapter = hostedRegistration(
    registration(settings, fetcher),
    settings.messages,
  );
  return { adapter, settings, ...data };
}

function hostedWithHeldScalars(
  settings: ReturnType<typeof cfg>,
  fetcher: ReturnType<typeof fixtureData>["fetcher"],
  messageID: string,
) {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const declared = registration(settings, fetcher);
  const { core } = hostedRegistration({
    ...declared,
    create(context) {
      const adapter = declared.create({
        ...context,
        admission: {
          acquire({ lane }, { signal }) {
            signal.throwIfAborted();
            if (lane === "background") {
              return Promise.reject(
                new Error("Speculative reads are unavailable in this fixture"),
              );
            }
            return Promise.resolve({ release() {} });
          },
        },
      });
      adapter.messages.scalars = async function holdScalars() {
        entered.resolve();
        await held.promise;
        return { page: { activePrompt: { messageID } } };
      };
      return adapter;
    },
  }, settings.messages);
  return { core, entered: entered.promise, release: held.resolve };
}

Deno.test("V1 hosted page publishes its bodies while native scalar metadata is held", async function testHostedPageBeforeScalars() {
  const { settings, fetcher, reads } = fixtureData();
  const { core, entered, release } = hostedWithHeldScalars(
    settings,
    fetcher,
    "m19",
  );
  let published: readonly string[] | undefined, settled = false;
  const result = core.listMessages("opcv1-s", {
    publish(page) {
      published = page.items.map(function id(item) {
        return item.id;
      });
    },
  }).then(function completed(page) {
    settled = true;
    return page;
  });
  try {
    await Promise.race([entered, result]);
    await waitFor(() => published, Boolean);
    assertEquals(published?.at(-1), "m19");
    assertEquals(settled, false);
    assertEquals(
      reads.filter(({ pathname }) => pathname.endsWith("/message")).length,
      1,
    );
    release();
    assertEquals((await result).prompt?.id, "m19");
    assertEquals(
      reads.filter(({ pathname }) => pathname.endsWith("/message")).length,
      1,
    );
  } finally {
    release();
    await result;
    await core.stop();
  }
});

Deno.test("V1 contract page retains the active prompt outside the older page", async function testContractPagePrompt() {
  const { adapter } = hostedFixture();
  const call = { signal: new AbortController().signal };
  const id = "opcv1-s" as SessionID;
  const head = await adapter.contract.messages.list({ id }, call);
  assertEquals(head.page?.session?.id, id);
  assertEquals(head.items[0].parts[0].text, "Real prompt");
  assertEquals(head.page?.activePrompt?.messageID, "m19");
  const tail = await adapter.contract.messages.list(
    { id, before: head.older },
    call,
  );
  assertEquals(
    tail.items.map(function idOf(item) {
      return item.id;
    }),
    [
      "m00",
      "m01",
      "m02",
      "m03",
      "m04",
      "m05",
      "m06",
      "m07",
      "m08",
      "m09",
    ],
  );
  assertEquals(tail.older, undefined);
  assertEquals(tail.page?.activePrompt?.messageID, "m19");
});

Deno.test("V1 reverted pages publish bodies before waiting for page scalars", async function testRevertedPageBeforeScalars() {
  const { settings, fetcher, cutoff, reads } = fixtureData();
  cutoff("m10");
  const { core, entered, release } = hostedWithHeldScalars(
    settings,
    fetcher,
    "m09",
  );
  let last: string | undefined;
  const result = core.listMessages("opcv1-s", {
    publish(page) {
      last = page.items.at(-1)?.id;
    },
  });
  try {
    await Promise.race([entered, result]);
    assertEquals(last, "m09");
    assertEquals(
      reads.find((url) => url.pathname.endsWith("/message/m10"))?.searchParams
        .get("directory"),
      "/project",
    );
    release();
    assertEquals((await result).prompt?.id, "m09");
  } finally {
    release();
    await result;
    await core.stop();
  }
});

Deno.test("V1 scalar witnesses reuse prefetched selection until its evidence changes", async function testPrefetchedPageScalars() {
  const settings = cfg();
  const id = "opcv1-s" as SessionID;
  const signal = new AbortController().signal;
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  let bodies = 0, scalars = 0, agent = "build";
  const reader = new Messages(
    new Client(settings.harness, function unexpected() {
      return Promise.reject(new Error("Unexpected HTTP request"));
    }),
    () => "/p",
  );
  reader.page = function page() {
    bodies++;
    return Promise.resolve({ items: [], next: "older" });
  };
  const transcript = new Transcript({
    reader,
    policy: settings.messages,
    raw: () => Promise.resolve(raw),
    info: (raw) => Promise.resolve(mapSession(raw)),
    decorate: (message) => message,
    metadata: function metadata() {
      scalars++;
      return Promise.resolve({ boundaries: [], prompt: { id: "new", agent } });
    },
    prefetch: function prefetch() {
      return Promise.resolve({
        page: { items: [] },
        metadata: { boundaries: [], prompt: { id: "new", agent } },
      });
    },
  });
  try {
    const first = await transcript.readPageFacts(id, undefined, signal);
    await transcript.readPageScalars(
      { id, witness: first.scalarWitness! },
      signal,
    );
    const hit = await transcript.readPageFacts(id, first.older, signal);
    const cached = await transcript.readPageScalars({
      id,
      witness: hit.scalarWitness!,
    }, signal);
    assertEquals(cached.page?.activePrompt?.agent, "build");
    assertEquals([bodies, scalars], [1, 1]);

    const changed = await transcript.readPageFacts(id, first.older, signal);
    agent = "review";
    transcript.changed(id);
    assertEquals(changed.page?.activePrompt?.agent, "build");
    const refreshed = await transcript.readPageScalars({
      id,
      witness: changed.scalarWitness!,
    }, signal);
    assertEquals(refreshed.page?.activePrompt?.agent, "review");
    assertEquals([bodies, scalars], [1, 2]);
  } finally {
    transcript.release();
  }
});

Deno.test("V1 older scalar read settling late cannot overwrite a newer prompt on the same baseline", async function testOutOfOrderScalarReads() {
  const settings = cfg();
  const id = "opcv1-s" as SessionID;
  const signal = new AbortController().signal;
  const raw: Session = {
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "S",
    time: { created: 1, updated: 1 },
  };
  const gateA = Promise.withResolvers<
    { boundaries: []; prompt: { id: string; agent: string } }
  >();
  const gateB = Promise.withResolvers<
    { boundaries: []; prompt: { id: string; agent: string } }
  >();
  let calls = 0;
  const reader = new Messages(
    new Client(settings.harness, function unexpected() {
      return Promise.reject(new Error("Unexpected HTTP request"));
    }),
    () => "/p",
  );
  reader.page = function page() {
    return Promise.resolve({ items: [], next: "older" });
  };
  const transcript = new Transcript({
    reader,
    policy: settings.messages,
    raw: () => Promise.resolve(raw),
    info: (raw) => Promise.resolve(mapSession(raw)),
    decorate: (message) => message,
    metadata: function metadata() {
      calls++;
      return calls === 1 ? gateA.promise : gateB.promise;
    },
    prefetch: function prefetch() {
      return Promise.resolve({ page: { items: [] } });
    },
  });
  try {
    const pageA = await transcript.readPageFacts(id, undefined, signal);
    const pageB = await transcript.readPageFacts(id, undefined, signal);
    const readA = transcript.readPageScalars(
      { id, witness: pageA.scalarWitness! },
      signal,
    );
    const readB = transcript.readPageScalars(
      { id, witness: pageB.scalarWitness! },
      signal,
    );
    // Newer read B commits p2 first, then older read A settles with p1.
    gateB.resolve({ boundaries: [], prompt: { id: "p2", agent: "review" } });
    await readB;
    gateA.resolve({ boundaries: [], prompt: { id: "p1", agent: "build" } });
    await readA;
    // Standalone continuation (without deferred metadata) reuses baseline.prompt;
    // it must keep p2, not stale p1.
    await Promise.resolve();
    await Promise.resolve();
    delete (transcript.options as { metadata?: unknown }).metadata;
    const prefetched = await transcript.readPageFacts(id, pageB.older, signal);
    assertEquals(prefetched.page?.activePrompt?.messageID, "p2");
    assertEquals(prefetched.page?.activePrompt?.agent, "review");
  } finally {
    transcript.release();
  }
});

Deno.test("transcript pages retain exact native continuation and reuse initial session metadata", async () => {
  const f = hostedFixture();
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
  const f = hostedFixture();
  f.adapter.core.subscriptions("opcv1-s", 1);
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
  const f = hostedFixture();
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
  const f = hostedFixture();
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
  const f = hostedFixture();
  f.cutoff("m11");
  try {
    const reply = await f.adapter.core.snapshotMessages!("opcv1-s", {
      scope: { messageIDs: ["m10"], bodyOnly: true },
    });
    assertEquals(reply.items.map((item) => item.id), ["m10"]);
    assertEquals(reply.turns, {
      m10: { boundary: { turnID: "m10", complete: true } },
    });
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
  });
  const { core } = hostedNativePages(
    transcript,
    settings,
    testPublication(settings.messages),
  );
  const abort = new AbortController();
  const first = core.listMessages("opcv1-s", {}, abort.signal).catch((
    error,
  ) => error);
  const second = core.listMessages("opcv1-s", {});
  abort.abort();
  held.resolve(raw);
  try {
    assertEquals((await first).name, "AbortError");
    assertEquals((await second).session.id, "opcv1-s");
    assertEquals(rawReads, 1);
  } finally {
    transcript.release();
    await core.stop();
  }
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
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => held.promise,
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
  });
  const { core } = hostedNativePages(
    transcript,
    settings,
    testPublication(settings.messages),
  );
  const reading = core.listMessages("opcv1-s", {});
  transcript.observe({ ...raw, revert: { messageID: "cutoff" } });
  held.resolve(raw);
  try {
    await assertRejects(() => reading);
  } finally {
    transcript.release();
    await core.stop();
  }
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
  });
  const { core } = hostedNativePages(transcript, settings, publication);
  const reading = core.listMessages("opcv1-s", {});
  transcript.observe({
    ...raw,
    title: "Renamed",
    time: { created: 1, updated: 2 },
  });
  held.resolve(raw);
  try {
    const page = await reading;
    assertEquals(page.session.title, "Renamed");
    assertEquals(page.clock.epoch, page.from.epoch);
    assertEquals(page.version, { generation: 0, revision: 0 });
    assertEquals(reads, 1);
  } finally {
    transcript.release();
    await core.stop();
  }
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
  });
  transcript.observe(raw);
  await transcript.readPageFacts("opcv1-s");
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
  });
  await transcript.readPageFacts("opcv1-s");
  const reading = transcript.session("opcv1-s");
  transcript.observe({ ...raw, revert: { messageID: "cutoff" } });
  held.resolve(raw);
  assertEquals((await reading).revert?.boundaryID, "cutoff");
});

Deno.test("native transcript authority versions change for rollback/restore and producer resets, never ordinary metadata or demand release", async () => {
  const settings = cfg();
  const id = "opcv1-s" as SessionID;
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
    reader: new Messages(
      new Client(settings.harness, () => Promise.resolve(Response.json([]))),
      () => "/p",
    ),
    raw: () => Promise.resolve(raw),
    info: (value) => Promise.resolve(mapSession(value)),
    decorate: (message) => message,
  });
  const host = hostedNativePages(transcript, settings, publication);
  function invalidate(value: unknown) {
    invalidations.push(value);
  }
  const bridge = createReportBridge({
    publication,
    sink: {
      invalidate,
      connection() {},
      indexReset() {},
      indexUpsert() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
    },
    now: Date.now,
    diagnostic() {},
    startGeneration: () => 0,
  });
  const { stream } = bridge.open({});
  function observe(value: Session) {
    transcript.observe(value);
    bridge.sessions({ stream, upsert: [sessionReadFact(mapSession(value))] });
    bridge.transcript({
      stream,
      session: id,
      state: value.revert
        ? {
          revert: {
            boundaryID: value.revert.messageID,
            messageIDs: [],
            files: [],
          },
        }
        : { cleared: ["revert"] },
    });
  }
  try {
    const first = await host.core.listMessages("opcv1-s", {});
    bridge.observeSessionRevert(sessionReadFact(mapSession(raw)), false);
    observe({
      ...raw,
      title: "Renamed",
      time: { created: 1, updated: 2 },
    });
    assertEquals(invalidations, []);
    assertEquals(replay.version("opcv1-s"), first.version);
    const reverted = { ...raw, revert: { messageID: "cutoff" } };
    observe(reverted);
    observe(reverted);
    assertEquals(invalidations, [{
      sessionID: "opcv1-s",
      version: { generation: 0, revision: 1 },
    }]);
    assertEquals(replay.version("opcv1-other"), first.version);
    observe(raw);
    assertEquals(invalidations.at(-1), {
      sessionID: "opcv1-s",
      version: { generation: 0, revision: 2 },
    });
    transcript.release("opcv1-s");
    publication.release("opcv1-s");
    assertEquals(invalidations.length, 2);
    assertEquals(replay.version("opcv1-s"), { generation: 0, revision: 2 });
    bridge.close({ stream });
    transcript.invalidate();
    await host.start(id, invalidate);
    assertEquals(invalidations.at(-1), {
      version: { generation: 1, revision: 0 },
    });
    assertEquals(replay.version("opcv1-other"), { generation: 1, revision: 0 });
  } finally {
    bridge.dispose();
    transcript.release();
    await host.core.stop();
  }
});
