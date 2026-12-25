// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { Account, accountFacts, isSignedOut, signInText } from "../account.ts";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import { call, fixture, threadReplies } from "./fixture.ts";

const signedOut = { account: null, requiresOpenaiAuth: true };
const signedIn = {
  account: {
    type: "chatgpt",
    email: "a@example.org",
    planType: "plus",
    workspaceName: null,
  },
  requiresOpenaiAuth: true,
};

Deno.test("signed out says where to sign in", () => {
  const [{ methods, connections }] = accountFacts(signedOut);
  assertEquals(methods[0].source, {
    description: "Codex is signed out.",
    state: "signed-out",
    reason: "Run codex login in this container.",
  });
  assertEquals(connections, []);
});

Deno.test("signed in shows whose account it is and nothing secret", () => {
  const [{ methods, connections }] = accountFacts({
    ...signedIn,
    account: { ...signedIn.account, accessToken: "secret" },
  });
  assertEquals(methods[0].source, {
    description: "Codex uses ChatGPT.",
    state: "signed-in",
    account: { email: "a@example.org", plan: "plus" },
  });
  assertEquals(connections, [
    { kind: "environment", label: "a@example.org", needsAuth: false },
  ]);
  assertEquals(
    accountFacts({ account: { type: "apiKey" } })[0].connections[0].label,
    "API key",
  );
});

Deno.test("a provider without sign-in shows no account", () => {
  assertEquals(accountFacts({ account: null, requiresOpenaiAuth: false }), []);
});

Deno.test("only a missing account that is required is signed out", () => {
  assertEquals(
    [signedOut, signedIn, { account: null }, undefined].map(isSignedOut),
    [true, false, false, false],
  );
});

Deno.test("connecting looks again, and never signs in by itself", async () => {
  let answer: unknown = signedOut, restarts = 0, login: unknown = signedOut;
  const methods: string[] = [];
  const { capability } = new Account({
    read(method) {
      methods.push(method);
      return Promise.resolve(answer);
    },
    restart() {
      restarts++;
      answer = login;
      return Promise.resolve();
    },
  });
  const start = () =>
    capability.start!({
      integrationID: "openai",
      kind: "external",
      methodID: "codex-login",
    }, call);
  await assertRejects(start, AdapterFailure, signInText);
  login = signedIn;
  assertEquals([await start(), restarts], [{}, 2]);
  assertEquals([await start(), restarts], [{}, 2]);
  assertEquals(new Set(methods), new Set(["account/read"]));
  await assertRejects(
    () =>
      capability.start!(
        { integrationID: "openai", kind: "key", key: "k" },
        call,
      ),
    AdapterFailure,
  );
  await assertRejects(
    () =>
      capability.account!({
        integrationID: "openai",
        connectionID: "x",
        kind: "remove",
      }, call),
    AdapterFailure,
  );
});

Deno.test("a login in the container is noticed by the next session or prompt", async () => {
  let login: unknown = signedOut;
  const seen = new Map<number, unknown>();
  const f = fixture(threadReplies({
    // Like Codex, a child keeps the account it started with.
    "account/read": (_params, { number }) => {
      if (!seen.has(number)) seen.set(number, login);
      return seen.get(number);
    },
  }));
  await f.start();
  const prompt = () =>
    f.adapter.capabilities.prompt!.send!({
      id: ids.encode("th"),
      correlation: `m${f.server.children.length}`,
      parts: [{ kind: "text", text: "x" }],
    }, call);
  login = signedIn;
  await prompt();
  assertEquals(f.server.children.length, 2);
  assertEquals(f.server.received.at(-1)?.child, 2);
  await f.native(["turn/completed", {
    turn: { id: "t1", status: "completed" },
  }]);
  await prompt();
  assertEquals(f.server.children.length, 2);
  await f.adapter.stop();
});

Deno.test("looking for a login never cuts off work or an empty session", async () => {
  const f = fixture(threadReplies({ "account/read": () => signedOut }));
  await f.start();
  const { capabilities: ports } = f.adapter;
  const create = () =>
    ports["sessions.create"]!.create!({
      workspace: { kind: "directory", path: "/w" },
      idempotencyKey: "one",
    }, call);
  const { session: { id } } = await create();
  const { children } = f.server;
  assertEquals(children.length, 2);
  await ports.prompt!.send!({
    id,
    correlation: "m1",
    parts: [{ kind: "text", text: "x" }],
  }, call);
  await create();
  assertEquals([children.length, children[1].ended], [2, false]);
  await f.adapter.stop();
});

Deno.test("signed out keeps the instance connected, a login is noticed", async () => {
  let answer: unknown = signedOut;
  const f = fixture(threadReplies({ "account/read": () => answer }));
  await f.start();
  const { providers } = f.adapter.capabilities;
  const state = async () =>
    (await providers!.list!({}, call)).items[0].methods[0].source?.state;
  assertEquals([await state(), f.states()], [
    "signed-out",
    ["connecting", "connected"],
  ]);
  answer = signedIn;
  await f.native(["account/updated", { authMode: "chatgpt" }]);
  const last = f.observed.at(-1);
  assertEquals(last?.kind === "status" && last.value, {
    changed: ["providers", "catalogs.directory"],
  });
  assertEquals(await state(), "signed-in");
  await f.adapter.stop();
});
