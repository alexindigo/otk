// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  RagDocument,
  RagHit,
  RagSearchResult,
  RagStatus,
  RpcMethod,
  RpcParams,
  RpcResult,
} from "@otk/protocol";
import {
  createKnowledgeSearch,
  knowledgeAnswerParts,
} from "../knowledge-search.ts";
import type { RequestOptions } from "../requests.ts";
import { createState } from "../state.ts";

const capabilities = {
  sessions: true,
  notes: true,
  documents: true,
  logs: true,
  projectScope: false,
  ask: true,
};
const available: RagStatus = { state: "available", capabilities };
const hit: RagHit = {
  id: "1",
  ref: "first",
  kind: "session",
  title: "First session",
  snippet: "First hit",
  session: { sessionID: "tstv1-sample" },
};
const note: RagHit = {
  id: "2",
  ref: "second",
  kind: "note",
  title: "Second note",
  snippet: "Second hit",
};

function fixture() {
  const calls: {
    method: RpcMethod;
    params: unknown;
    signal?: AbortSignal;
    fulfill(value: unknown): void;
    reject(cause: unknown): void;
  }[] = [];
  const model = createKnowledgeSearch(
    {
      call<M extends RpcMethod>(
        method: M,
        params: RpcParams<M>,
        options?: AbortSignal | RequestOptions,
      ): Promise<RpcResult<M>> {
        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        calls.push({
          method,
          params,
          signal: options instanceof AbortSignal ? options : options?.signal,
          fulfill: resolve,
          reject,
        });
        return promise as Promise<RpcResult<M>>;
      },
    },
    createState,
    "fixture",
  );
  async function check(status = available) {
    const checking = model.check();
    calls.at(-1)!.fulfill(status);
    await checking;
  }
  return { calls, model, check };
}

Deno.test("knowledge status keeps unconfigured and unavailable distinct", async () => {
  const { calls, model, check } = fixture();
  await check({
    state: "unconfigured",
    capabilities: { ...capabilities, ask: false },
  });
  assertEquals(model.state.status, "unconfigured");
  const checking = model.check();
  assertEquals(model.state.status, "checking");
  calls.at(-1)!.reject(new Error("Offline"));
  await checking;
  assertEquals(model.state.status, "unavailable");
  const retry = model.retry();
  assertEquals(calls.at(-1)!.method, "rag.status");
  calls.at(-1)!.fulfill(available);
  await retry;
  assertEquals(model.state.status, "available");
});

Deno.test("a superseding search aborts and discards an older response", async () => {
  const { calls, model, check } = fixture();
  await check();
  model.setQuery("first");
  const first = model.submit();
  const captured = calls.at(-1)!;
  assertEquals(model.state.searchPhase, "searching");
  model.setQuery("second");
  const second = model.submit();
  assertEquals(captured.signal?.aborted, true);
  calls.at(-1)!.fulfill({ hits: [note], issues: [] });
  await second;
  captured.fulfill({ hits: [hit], issues: [] });
  await first;
  assertEquals(model.state.searchPhase, "results");
  assertEquals(model.state.hits, [note]);
});

Deno.test("Load more and Retry replay the captured search inputs", async () => {
  const { calls, model, check } = fixture();
  await check();
  model.setQuery("original");
  model.toggleKind("session");
  const first = model.submit();
  calls.at(-1)!.fulfill(
    {
      hits: [hit],
      issues: [{ source: "notes", message: "Notes unavailable" }],
      nextCursor: "1",
      total: 2,
    } satisfies RagSearchResult,
  );
  await first;
  model.setQuery("edited");
  model.toggleKind("note");
  const paging = model.loadMore();
  const second = calls.at(-1)!;
  assertEquals(second.params, {
    query: "original",
    kinds: ["session"],
    cursor: "1",
  });
  second.reject(new Error("Unavailable"));
  await paging;
  assertEquals(model.state.searchPhase, "failed");
  assertEquals(model.state.hits, [hit]);
  const retry = model.retry();
  assertEquals(calls.at(-1)!.params, second.params);
  calls.at(-1)!.fulfill({ hits: [hit, note], issues: [], total: 2 });
  await retry;
  assertEquals(model.state.hits, [hit, note]);
  assertEquals(model.state.nextCursor, undefined);
  assertEquals(model.state.query, "edited");
});

Deno.test("reader paging and Back preserve the results; disposal cancels Ask", async () => {
  const { calls, model, check } = fixture();
  await check();
  model.setQuery("fixture");
  const search = model.submit();
  calls.at(-1)!.fulfill({ hits: [hit], issues: [] });
  await search;
  const reading = model.read(hit);
  assertEquals(model.state.readerPhase, "reading");
  calls.at(-1)!.fulfill(
    {
      title: "Passage",
      kind: "session",
      blocks: [{ text: "Match", matched: true }],
      nextCursor: "2",
    } satisfies RagDocument,
  );
  await reading;
  assertEquals(model.state.readerPhase, "ready");
  const paging = model.readPage("2");
  const read = calls.at(-1)!;
  assertEquals(read.params, { ref: hit.ref, cursor: "2" });
  model.back();
  assertEquals(read.signal?.aborted, true);
  read.fulfill({ title: "Late page", kind: "session", blocks: [] });
  await paging;
  assertEquals(model.state.readerPhase, "closed");
  assertEquals(model.state.hits, [hit]);
  assertEquals(model.sessionTarget(hit), {
    sidecarId: "fixture",
    sessionID: "tstv1-sample",
  });
  assertEquals(model.sessionTarget(note), undefined);
  model.setMode("ask");
  const asking = model.submit();
  const answer = calls.at(-1)!;
  assertEquals(model.state.askPhase, "asking");
  model.dispose();
  assertEquals(answer.signal?.aborted, true);
  answer.fulfill({ answer: "Late", found: true, citations: [], warnings: [] });
  await asking;
  assertEquals(model.state.answer, undefined);
});

Deno.test("Ask distinguishes abstention and parses only supplied citation IDs", async () => {
  const { calls, model, check } = fixture();
  await check();
  model.setMode("ask");
  model.setQuery("Do we know?");
  const asking = model.submit();
  calls.at(-1)!.fulfill({
    answer: "Unanswered",
    found: false,
    citations: [{ id: 1, hit }],
    warnings: [],
  });
  await asking;
  assertEquals(model.state.askPhase, "no-answer");
  assertEquals(model.state.answer?.citations[0].hit, hit);
  assertEquals(knowledgeAnswerParts("<b>Plain [1] [2]</b>", [{ id: 1, hit }]), [
    { text: "<b>Plain " },
    { text: "[1]", citation: { id: 1, hit } },
    { text: " [2]</b>" },
  ]);
});
