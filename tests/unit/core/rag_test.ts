// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import type { Harness } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
import { type RagAdapter, RagError, type RagHit } from "@otk/rag-contract";
import { loadServiceConfig } from "../../../core/config/loader.ts";
import { registerRag, resolveRagSession } from "../../../core/features/rag.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { configuredRag } from "../../../main.ts";
import { test } from "../../support/resources.ts";
import { defaultsPath, fixture } from "./support.ts";

const disabled = {
  sessions: false,
  notes: false,
  documents: false,
  logs: false,
  projectScope: false,
  ask: false,
};

const hit: RagHit = {
  id: "1",
  kind: "session",
  title: "Indexed session",
  snippet: "Fixture text",
  ref: "opaque",
  nativeSessionID: "sample",
  session: { sessionID: "badv1-unverified" },
};

function adapter(overrides: Partial<RagAdapter> = {}): RagAdapter {
  return {
    id: "fixture",
    label: "Fixture",
    status: () =>
      Promise.resolve({ state: "available", capabilities: disabled }),
    search: () => Promise.resolve({ hits: [hit], issues: [] }),
    read: () =>
      Promise.resolve({ title: "Document", kind: "note", blocks: [] }),
    ...overrides,
  };
}

function registry() {
  return new RpcRegistry({ capabilities: {} } as Harness, undefined);
}

test("RAG URL starts empty and participates in normal config layering", async () => {
  const defaults = loadServiceConfig({ defaultsPath, env: {} });
  assertEquals(defaults.config.rag.url, "");
  const shipped = fromFileUrl(
    new URL("../../../defaults/otk.toml", import.meta.url),
  );
  assertEquals(
    loadServiceConfig({ defaultsPath: shipped, env: {} }).config.rag.url,
    "",
  );
  const overlayPath = join(await fixture(), "rag.toml");
  await Deno.writeTextFile(overlayPath, '[rag]\nurl="http://file.example"\n');
  const overlay = loadServiceConfig({ defaultsPath, overlayPath, env: {} });
  assertEquals(overlay.config.rag.url, "http://file.example");
  const override = loadServiceConfig({
    defaultsPath,
    overlayPath,
    env: { OTK_RAG_URL: "" },
  });
  assertEquals(override.config.rag.url, "");
  assertEquals(override.envOverridden, ["rag.url"]);
});

test("invalid RAG configuration warns safely and does not construct an adapter", () => {
  const warnings: string[] = [];
  const diagnostic = (_level: string, message: string) =>
    warnings.push(message);
  assertEquals(configuredRag(" ", diagnostic), undefined);
  assertEquals(warnings, []);
  assertEquals(
    configuredRag("http://user:secret@example.test", diagnostic),
    undefined,
  );
  assertEquals(warnings.length, 1);
  assert(warnings[0].includes("OTK_RAG_URL"));
  assert(!warnings[0].includes("secret"));
  assertEquals(
    configuredRag(" https://example.test ", diagnostic)?.id,
    "agora",
  );
});

test("unconfigured RAG supplies status and rejects all demand methods", async () => {
  const rpc = registry();
  registerRag(rpc, undefined);
  assertEquals(await rpc.dispatch("rag.status", {}), {
    state: "unconfigured",
    capabilities: disabled,
  });
  for (
    const [method, input] of [
      ["rag.search", { query: "fixture" }],
      ["rag.read", { ref: "opaque" }],
      ["rag.ask", { question: "fixture" }],
    ] as const
  ) {
    const failure = await assertRejects(
      () => rpc.dispatch(method, input),
      OperationFailure,
    );
    assertEquals(failure.code, "rag.unconfigured");
    assertEquals(failure.outcome, "rejected");
  }
});

test("RAG resolves only a unique exact registered identity", () => {
  const codes = ["onev1", "onev1", "twov1"];
  const owners = new Map([["onev1-sample-other", "first"]]);
  assertEquals(resolveRagSession("sample", codes, owners), undefined);
  owners.set("onev1-sample", "first");
  assertEquals(resolveRagSession("sample", codes, owners), "onev1-sample");
  owners.set("twov1-sample", "second");
  assertEquals(resolveRagSession("sample", codes, owners), undefined);
  assertEquals(resolveRagSession("not a session", codes, owners), undefined);
});

test("RAG search and Ask strip adapter navigation and expose only resolved sessions", async () => {
  const rpc = registry();
  const unowned = { ...hit, id: "2", nativeSessionID: "elsewhere" };
  registerRag(
    rpc,
    adapter({
      search: () => Promise.resolve({ hits: [hit, unowned], issues: [] }),
      ask: () =>
        Promise.resolve({
          answer: "[1] and [2]",
          found: true,
          warnings: [],
          citations: [{ id: 1, hit }, { id: 2, hit: unowned }],
        }),
    }),
    (id) => id === "sample" ? "onev1-sample" : undefined,
  );
  const expected = {
    id: "1",
    kind: "session",
    title: "Indexed session",
    snippet: "Fixture text",
    ref: "opaque",
    session: { sessionID: "onev1-sample" },
  };
  const { session: _session, ...unverified } = expected;
  assertEquals(await rpc.dispatch("rag.search", { query: "sample" }), {
    hits: [expected, { ...unverified, id: "2" }],
    issues: [],
  });
  assertEquals(await rpc.dispatch("rag.ask", { question: "Where?" }), {
    answer: "[1] and [2]",
    found: true,
    warnings: [],
    citations: [{ id: 1, hit: expected }, {
      id: 2,
      hit: { ...unverified, id: "2" },
    }],
  });
});

test("RAG yields while its adapter waits and propagates cancellation", async () => {
  const rpc = registry();
  const controller = new AbortController();
  const observed: AbortSignal[] = [];
  const waiting: Promise<unknown>[] = [];
  const pending = Promise.withResolvers<{ hits: []; issues: [] }>();
  registerRag(
    rpc,
    adapter({
      search(_input, signal) {
        if (signal) observed.push(signal);
        signal?.addEventListener("abort", () => pending.reject(signal.reason));
        return pending.promise;
      },
    }),
  );
  const result = rpc.prepare("rag.search", { query: "sample" }).run({
    signal: controller.signal,
    key: { clientID: "fixture", key: "fixture", window: "fixture" },
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
    local() {
      throw new Error("RAG must not write.");
    },
    wait<T>(value: Promise<T>) {
      waiting.push(value);
      return value;
    },
  });
  assertEquals(observed, [controller.signal]);
  assert(waiting.includes(pending.promise));
  const reason = new DOMException("Canceled", "AbortError");
  controller.abort(reason);
  assertEquals(await assertRejects(() => result), reason);
});

test("RAG classifies adapter errors without retaining the underlying text", async () => {
  for (
    const [code, outcome] of [
      ["busy", "unavailable"],
      ["unavailable", "unavailable"],
      ["timeout", "unavailable"],
      ["invalid", "rejected"],
      ["not-found", "rejected"],
      ["invalid-response", "unavailable"],
    ] as const
  ) {
    const rpc = registry();
    registerRag(
      rpc,
      adapter({
        search: () =>
          Promise.reject(new RagError(code, "private query excerpt")),
      }),
    );
    const failure = await assertRejects(
      () => rpc.dispatch("rag.search", { query: "private query" }),
      OperationFailure,
    );
    assertEquals(failure.outcome, outcome);
    assertEquals(failure.code, `rag.${code}`);
    assertEquals(failure.cause, undefined);
    assert(!failure.facts?.reason?.includes("private query"));
  }
});
