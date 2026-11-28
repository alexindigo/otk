// SPDX-License-Identifier: LGPL-3.0-only
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { assertEquals } from "@std/assert";
import { createSession } from "../session.ts";
import type { SidecarConnection } from "../connection.ts";
import { shellEntry } from "./shell-fixture.ts";
import { createInputGuard } from "../input-guard.ts";
import { createDrafts } from "../drafts.ts";
import { RequestLifetimes } from "../request-lifetime.ts";
// Q5 page reads carry a reserved intent and its cancellation in RequestOptions.
const intent = () => ({
  key: crypto.randomUUID(),
  clientID: "fixture",
  window: "fixture",
});
Deno.test("deleted selection is metadata-only, aborts live content, and resurrection acquires once", async () => {
  const entry = shellEntry("tstv1-one");
  entry.deleted = { at: 1, how: "provider" };
  const calls: unknown[] = [];
  const c = {
    attention: new RequestLifetimes(),
    messages: fixtureMessagePolicy,
    subscribe: (...args: unknown[]) => calls.push(args),
    supports: () => false,
    rpc: {
      intent,
      call: (
        method: string,
        _p: unknown,
        options?: { signal?: AbortSignal },
      ) => {
        const signal = options?.signal;
        calls.push(method);
        return new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason))
        );
      },
    },
  } as unknown as SidecarConnection;
  const session = createSession(() => c, () => entry);
  try {
    session.open({ sidecarId: "local", sessionID: entry.id });
    assertEquals(Reflect.get(session.state, "view"), "deleted");
    assertEquals(session.state.info?.title, entry.title);
    assertEquals(calls, []);
    delete entry.deleted;
    session.receive("local", { t: "index.snapshot", rev: 1, entries: [entry] });
    await Promise.resolve();
    assertEquals(Reflect.get(session.state, "view"), "content");
    assertEquals(calls.filter((call) => call === "session.messages").length, 1);
    entry.deleted = { at: 2, how: "provider" };
    session.receive("local", { t: "index.snapshot", rev: 2, entries: [entry] });
    assertEquals(Reflect.get(session.state, "view"), "deleted");
    assertEquals(session.state.content.messages, []);
    assertEquals(session.models, undefined);
  } finally {
    session.stop();
  }
});
Deno.test("deleted attention input survives unmount and ordinary navigation never asks to discard", () => {
  let deleted = false;
  const guard = createInputGuard({
    drafts: createDrafts(),
    key: () => "local/tstv1-one",
    confirm: () => {
      throw new Error("Unexpected confirmation");
    },
    ...{ retain: () => deleted },
  });
  guard.mark("permissions", true, "Keep this unsent feedback");
  deleted = true;
  guard.mark("permissions", false);
  assertEquals(guard.dirty("permissions"), true);
  assertEquals(guard.retained(), [{
    owner: "permissions",
    value: "Keep this unsent feedback",
  }]);
  assertEquals(guard.release(), true);
  assertEquals(guard.retained().length, 1);
  guard.clear();
  assertEquals(guard.retained(), []);
});

Deno.test("an authoritative tombstone does not admit the live composer before the scoped index arrives", () => {
  const c = {
    attention: new RequestLifetimes(),
    rpc: {
      call: () => {
        throw new Error("metadata-only route must not have a native reader");
      },
    },
  } as unknown as SidecarConnection;
  const session = createSession(
    () => c,
    () => undefined,
    undefined,
    undefined,
    true,
  );
  try {
    // An empty initial snapshot is not proof that a selected tombstone is live.
    session.receive("local", { t: "index.snapshot", rev: 1, entries: [] });
    session.open({
      sidecarId: "local",
      sessionID: "tstv1-one",
      metadataOnly: true,
    });
    assertEquals(session.state.catalogReady, false);
    assertEquals(session.models, undefined);
    assertEquals(session.state.deleted, undefined);
  } finally {
    session.stop();
  }
});

Deno.test("removing a server retires its catalog readiness before a new direct selection", () => {
  const calls: string[] = [];
  const c = {
    attention: new RequestLifetimes(),
    messages: fixtureMessagePolicy,
    subscribe() {},
    supports: () => false,
    rpc: {
      intent,
      call: (
        method: string,
        _params: unknown,
        options?: { signal?: AbortSignal },
      ) => {
        const signal = options?.signal;
        calls.push(method);
        return new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason))
        );
      },
    },
  } as unknown as SidecarConnection;
  const session = createSession(
    () => c,
    () => undefined,
    undefined,
    undefined,
    true,
  );
  try {
    session.open({ sidecarId: "local", sessionID: "tstv1-first" });
    assertEquals(calls, []);
    session.receive("local", { t: "index.snapshot", rev: 0, entries: [] });
    assertEquals(calls, ["session.messages"]);
    session.open();
    Reflect.apply(Reflect.get(session, "removeServer"), session, ["local"]);
    session.open({ sidecarId: "local", sessionID: "tstv1-next" });
    assertEquals(calls.length, 1);
    session.receive("local", { t: "index.snapshot", rev: 0, entries: [] });
    assertEquals(calls.length, 2);
  } finally {
    session.stop();
  }
});
