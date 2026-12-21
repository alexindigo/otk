// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { RagError } from "@otk/rag-contract";
import { AgoraRagAdapter } from "../mod.ts";
import { decodeReaderRef, encodeReaderRef } from "../reader-ref.ts";
import { validateRagBaseUrl } from "../url.ts";
import askFixture from "./fixtures/ask.json" with { type: "json" };
import searchFixture from "./fixtures/search.json" with { type: "json" };

function fixture(responses: readonly Response[]) {
  const requests: Request[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const next = responses[requests.length];
    requests.push(new Request(input, init));
    if (!next) return Promise.reject(new Error("Unexpected request"));
    return Promise.resolve(next);
  };
  return {
    adapter: new AgoraRagAdapter({
      baseUrl: "https://retrieval.example/prefix/",
      fetch: fetcher,
    }),
    requests,
  };
}

Deno.test("base URL allows HTTP(S) and rejects credentials, query and fragments", () => {
  assertEquals(
    validateRagBaseUrl("https://retrieval.example/prefix///").href,
    "https://retrieval.example/prefix",
  );
  for (
    const url of [
      "file:///home/tester/fixture",
      "https://user:pass@retrieval.example",
      "https://@retrieval.example",
      "http://retrieval.example/?q=foo",
      "http://retrieval.example/#fragment",
      "http://retrieval.example/?",
      "http://retrieval.example/#",
    ]
  ) assertThrows(() => validateRagBaseUrl(url), RagError);
});

Deno.test("reader references round trip only typed reader calls", () => {
  const call = {
    tool: "read_session",
    args: { session_id: "sample-1", layers: ["conversation"], before: 0 },
  } as const;
  const ref = encodeReaderRef(call);
  assertEquals(ref.startsWith("v1:"), true);
  assertEquals(decodeReaderRef(ref), call);
  for (
    const invalid of [
      { tool: "unknown", args: {} },
      { tool: "read_note", args: { path: "sample", extra: true } },
      { tool: "read_addition", args: { id: "sample", page: "2" } },
      { tool: "read_session", args: { session_id: 5 } },
    ]
  ) {
    assertThrows(() => encodeReaderRef(invalid), RagError);
    const encoded = btoa(JSON.stringify(invalid)).replaceAll("=", "");
    assertThrows(() => decodeReaderRef(`v1:${encoded}`), RagError);
  }
});

Deno.test("search preserves ranked groups, reader anchors and partial errors", async () => {
  const { adapter, requests } = fixture([
    Response.json(searchFixture),
    Response.json({ results: [], total: 0, next_offset: null, errors: [] }),
  ]);
  const result = await adapter.search({
    query: "sample",
    kinds: ["session", "note"],
    limit: 500,
  });
  assertEquals(
    requests[0].url,
    "https://retrieval.example/prefix/api/search/all",
  );
  assertEquals(requests[0].redirect, "error");
  assertEquals(await requests[0].json(), {
    query: "sample",
    sources: ["dev", "ops", "notes"],
    layers: ["conversation"],
    limit: 50,
    offset: 0,
  });
  assertEquals(result.total, 2);
  assertEquals(result.nextCursor, "1");
  assertEquals(result.issues, [{
    source: "notes",
    message: "Notes unavailable",
  }]);
  assertEquals(result.hits.length, 1);
  const [hit] = result.hits;
  assertEquals(hit.id, "dev:sample-1");
  assertEquals(hit.kind, "session");
  assertEquals(hit.nativeSessionID, "sample-1");
  assertEquals(hit.session, undefined);
  assertEquals(hit.snippet, "<em>literal text</em>");
  assertEquals(hit.passageCount, 2);
  assertEquals<unknown>(
    decodeReaderRef(hit.ref),
    searchFixture.results[0].read_call,
  );
  await adapter.search({
    query: "sample",
    kinds: [],
    cursor: result.nextCursor,
  });
  assertEquals(await requests[1].json(), {
    query: "sample",
    sources: null,
    layers: ["conversation"],
    limit: 20,
    offset: 1,
  });
  await assertRejects(
    () => adapter.search({ query: "sample", cursor: "1e9" }),
    RagError,
  );
  assertEquals(requests.length, 2);
});

Deno.test("a project-scoped request cannot silently search the full index", async () => {
  const { adapter, requests } = fixture([]);
  const error = await assertRejects(
    () => adapter.search({ query: "sample", scope: { projectID: "project" } }),
    RagError,
  );
  assertEquals(error.code, "unsupported");
  assertEquals(requests.length, 0);
});

Deno.test("session and maintenance readers preserve anchor arguments when paging", async () => {
  const { adapter, requests } = fixture([
    Response.json({
      title: "Synthetic session",
      project: "/projects/sample",
      page: 2,
      pages: 4,
      next_page: 3,
      exchanges: [{
        created: "2026-10-01T12:00:00Z",
        layer: "command",
        text: "Matched sample",
        matched: true,
      }],
    }),
    Response.json({
      title: "Synthetic log",
      path: "sample-log",
      page: 2,
      pages: 2,
      next_page: null,
      header: "Log header",
      entries: [{ headline: "Entry", text: "Details", matched: true }],
    }),
    Response.json({
      title: "Synthetic log",
      path: "sample-log",
      page: 1,
      pages: 2,
      next_page: 2,
      header: "",
      entries: [],
    }),
  ]);
  const session = await adapter.read({
    ref: encodeReaderRef(searchFixture.results[0].read_call),
    cursor: "2",
  });
  const sessionUrl = new URL(requests[0].url);
  assertEquals(sessionUrl.pathname, "/prefix/api/read/session");
  assertEquals(sessionUrl.searchParams.getAll("layers"), [
    "conversation",
    "command",
  ]);
  assertEquals(sessionUrl.searchParams.get("before"), "0");
  assertEquals(sessionUrl.searchParams.get("session_id"), "sample-1");
  assertEquals(sessionUrl.searchParams.get("account"), "dev");
  assertEquals(sessionUrl.searchParams.get("around"), "passage-1");
  assertEquals(sessionUrl.searchParams.get("page"), "2");
  assertEquals(session.previousCursor, "1");
  assertEquals(session.nextCursor, "3");
  assertEquals(session.blocks[0].matched, true);

  const ref = encodeReaderRef({
    tool: "read_maintenance",
    args: { path: "sample-log", around: "entry-1" },
  });
  const log = await adapter.read({ ref });
  assertEquals(new URL(requests[1].url).searchParams.has("page"), false);
  assertEquals(log.blocks.map(({ text }) => text), ["Log header", "Details"]);
  assertEquals(log.nextCursor, undefined);
  await adapter.read({ ref, cursor: log.previousCursor });
  const earlier = new URL(requests[2].url);
  assertEquals(earlier.searchParams.get("page"), "1");
  assertEquals(earlier.searchParams.get("around"), "entry-1");
});

Deno.test("Ask citations use the same reader and preserve the resolved document page", async () => {
  const { adapter, requests } = fixture([
    Response.json(askFixture),
    Response.json({
      title: "Synthetic manual",
      text: "A passage",
      page: 3,
      pages: 3,
      next_page: null,
    }),
    Response.json({
      title: "Synthetic note",
      path: "dir/with space.md",
      text: "Note content",
      page: 1,
      pages: 1,
      next_page: null,
    }),
  ]);
  const answer = await adapter.ask({ question: "Where?" });
  assertEquals(await requests[0].json(), {
    question: "Where?",
    stream: false,
    top_k: 8,
  });
  assertEquals(answer.citations[0].id, 1);
  const document = await adapter.read({ ref: answer.citations[0].hit.ref });
  assertEquals(new URL(requests[1].url).pathname, "/prefix/api/read/addition");
  assertEquals(new URL(requests[1].url).searchParams.get("page"), "3");
  assertEquals(document.blocks, [{ text: "A passage" }]);

  const note = await adapter.read({
    ref: encodeReaderRef({
      tool: "read_note",
      args: { path: "dir/with space.md", around: "passage" },
    }),
  });
  const noteUrl = new URL(requests[2].url);
  assertEquals(noteUrl.pathname, "/prefix/api/read/note");
  assertEquals(noteUrl.searchParams.get("path"), "dir/with space.md");
  assertEquals(noteUrl.searchParams.get("scope"), "section");
  assertEquals(note.blocks, [{ text: "Note content" }]);
});

Deno.test("status validates the response; HTTP and payload failures are typed", async () => {
  const { adapter } = fixture([
    Response.json({ tables: [{}, {}] }),
    Response.json({ detail: [{ msg: "Field required" }] }, { status: 422 }),
    Response.json({ detail: "No document" }, { status: 404 }),
    new Response("Try later", { status: 429 }),
    Response.json({ detail: "Service unavailable" }, { status: 503 }),
    Response.json({ tables: null }),
    new Response("x".repeat(4 * 1024 * 1024 + 1)),
  ]);
  assertEquals((await adapter.status()).message, "2 tables indexed");
  for (
    const [code, message] of [
      ["invalid", "Field required"],
      ["not-found", "No document"],
      ["busy", "Try later"],
      ["unavailable", "Service unavailable"],
      ["invalid-response", undefined],
      ["invalid-response", undefined],
    ]
  ) {
    const error = await assertRejects(
      () => adapter.status(),
      RagError,
      message,
    );
    assertEquals(error.code, code);
  }
});

Deno.test("caller cancellation reaches upstream and is not reported as an outage", async () => {
  const caller = new AbortController();
  const reason = new DOMException("Canceled", "AbortError");
  const adapter = new AgoraRagAdapter({
    baseUrl: "http://retrieval.example",
    fetch: (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const opening = adapter.status(caller.signal);
  caller.abort(reason);
  assertEquals(await assertRejects(() => opening), reason);
});
