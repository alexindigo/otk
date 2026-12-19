// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { V2Client } from "../client.ts";
import type { DiscoveredService } from "../discovery.ts";
import { V2Providers } from "../providers.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";

function testToken(payload: Record<string, unknown>) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return `fixture.${
    btoa(String.fromCharCode(...bytes)).replaceAll("+", "-")
      .replaceAll("/", "_").replace(/=+$/, "")
  }.fixture`;
}

Deno.test("account identity from JWTs allows only bounded display claims", async () => {
  const { jwtAccountIdentity } = await import("../credential-identity.ts");
  assertEquals(
    jwtAccountIdentity(testToken({
      "https://api.openai.com/profile": { email: " zoë@example.test " },
      "https://api.openai.com/auth": {
        chatgpt_plan_type: " Pro ",
        chatgpt_account_id: "private",
      },
      token: "private",
      org: "Unapproved",
    })),
    { email: "zoë@example.test", plan: "Pro" },
  );
  assertEquals(
    jwtAccountIdentity(testToken({
      email: "plain@example.test",
      "https://api.openai.com/profile": { email: "other@example.test" },
      preferred_username: "third@example.test",
    })),
    { email: "plain@example.test" },
  );
  assertEquals(
    jwtAccountIdentity(testToken({
      "https://api.openai.com/profile": ["ignored"],
      "https://api.openai.com/auth": { chatgpt_plan_type: "\u0000bad" },
      preferred_username: "person@example.test",
    })),
    { email: "person@example.test" },
  );
  assertEquals(
    jwtAccountIdentity(testToken({
      "https://api.openai.com/auth": { chatgpt_plan_type: "x".repeat(300) },
    })),
    { plan: "x".repeat(256) },
  );
  for (
    const token of [
      "opaque",
      "fixture._w.fixture",
      testToken({ preferred_username: "user" }),
      testToken({ email: " ", access_token: "private" }),
    ]
  ) {
    assertEquals(jwtAccountIdentity(token), undefined);
  }
});

test("account identity reads only OAuth access claims from the local credential table", async () => {
  const { readNativeCredentialIdentities } = await import(
    "../credential-identity.ts"
  );
  const root = await tempDir("v2-display-identity-");
  const path = root + "/credentials.db";
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE credential(id TEXT PRIMARY KEY, value TEXT)");
    const insert = db.prepare("INSERT INTO credential VALUES (?, ?)");
    const access = testToken({ email: "user@example.test" });
    insert.run("browser", JSON.stringify({ type: "oauth", access }));
    insert.run("key", JSON.stringify({ type: "api", access }));
    insert.run("opaque", JSON.stringify({ type: "oauth", access: "private" }));
    insert.run("refresh", JSON.stringify({ type: "oauth", refresh: access }));
    const source = {
      path,
      files: {
        local: ({ path }: { path: string }) => Promise.resolve({ path }),
        shared: () => Promise.resolve({}),
      },
    };
    const signal = new AbortController().signal;
    assertEquals(
      await readNativeCredentialIdentities(source, signal),
      new Map([
        ["browser", { email: "user@example.test" }],
      ]),
    );
    db.exec("DROP TABLE credential");
    assertEquals(
      await readNativeCredentialIdentities(source, signal),
      undefined,
    );
  } finally {
    db.close();
  }
});

Deno.test("account identity last-good evidence is scoped to the native client generation", async () => {
  const service = {
    endpoint: { url: "http://127.0.0.1:1" },
  } as DiscoveredService;
  const externalAccount = { email: "external@example.test" };
  const fetcher: typeof fetch = (input, init) => {
    const { pathname } = new URL(new Request(input, init).url);
    if (pathname === "/api/mcp") {
      return Promise.resolve(Response.json({ data: [] }));
    }
    assertEquals(pathname, "/api/integration");
    return Promise.resolve(Response.json({
      data: [{
        id: "fixture",
        name: "Fixture",
        methods: [],
        connections: [
          {
            type: "credential",
            id: "oauth",
            label: "Default",
            method: "oauth",
          },
          { type: "credential", id: "key", label: "Other", method: "key" },
        ],
      }, {
        id: "claude-agent",
        name: "Tool",
        methods: [{
          type: "external",
          id: "claude-login",
          label: "Claude login",
        }],
        connections: [{
          type: "credential",
          method: "external",
          id: "external",
          label: "Tool",
        }],
      }],
    }));
  };
  const client = () =>
    new V2Client(service, 1000, new AbortController().signal, fetcher);
  let current = client();
  const account = { email: "user@example.test" };
  let evidence: ReadonlyMap<string, typeof account> | undefined = new Map([
    ["oauth", account],
    ["key", account],
  ]);
  const providers = new V2Providers(
    () => current,
    undefined,
    undefined,
    {
      snapshot: () => ({
        state: "signed-in",
        description: "Uses the tool",
        account: externalAccount,
      }),
      refresh: () => undefined,
      retire: () => {},
    },
    () => Promise.resolve(evidence),
  );
  const accounts = async () => {
    const [native, external] = await providers.list({});
    assertEquals(external.connections[0].account, externalAccount);
    return native.connections.map((row) => row.account);
  };
  assertEquals(await accounts(), [account, undefined]);
  evidence = undefined;
  assertEquals(await accounts(), [account, undefined]);
  current = client();
  assertEquals(await accounts(), [undefined, undefined]);
  evidence = new Map([["oauth", account]]);
  assertEquals(await accounts(), [account, undefined]);
  evidence = new Map();
  assertEquals(await accounts(), [undefined, undefined]);
});

Deno.test("provider integration maps V2 location, projects summaries and never reads raw credentials", async () => {
  const generation = new AbortController();
  const called: string[] = [];
  const integration = {
    id: "test",
    name: "Test",
    metadata: { unnecessary: "secret" },
    methods: [{ type: "key" }, {
      type: "oauth",
      id: "browser",
      label: "Browser",
    }],
    connections: [{
      type: "credential",
      id: "saved",
      label: "Default",
      method: "key",
      value: "secret",
    }],
  };
  const time = { created: Date.now(), expires: Date.now() + 60_000 };
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    called.push(route);
    const data = (data: unknown) => Response.json({ data });
    switch (route) {
      case "GET /api/mcp":
        return data([]);
      case "GET /api/integration":
        assertEquals(url.searchParams.get("location[directory]"), "/work");
        return data([integration]);
      case "GET /api/integration/test":
        return data(integration);
      case "POST /api/integration/test/connect/key": {
        const { key } = await request.json();
        return Response.json({ message: `Failed: ${key}` }, { status: 400 });
      }
      case "POST /api/integration/test/connect/oauth":
        return data({
          attemptID: "try",
          url: "https://example.test/auth",
          instructions: "Sign in",
          mode: "auto",
          time,
        });
      case "GET /api/integration/test/connect/oauth/try":
        return data({ status: "pending", time });
      case "DELETE /api/credential/saved":
        return new Response(null, { status: 204 });
      default:
        return new Response("Unexpected request", { status: 500 });
    }
  };
  const service = {
    endpoint: { url: "http://127.0.0.1:1" },
  } as DiscoveredService;
  let native = new V2Client(service, 1000, generation.signal, fetcher);
  const providers = new V2Providers(() => native);
  const rows = await providers.list({ directory: "/work" });
  assertEquals(rows[0].connections, [{
    kind: "credential",
    id: "saved",
    label: "Default",
    method: "key",
    needsAuth: false,
  }]);
  assert(!JSON.stringify(rows).includes("secret"));
  const failure = await assertRejects(
    () =>
      providers.start({
        integrationID: "test",
        kind: "key",
        key: "fixture-sensitive",
      }),
    OperationFailure,
  );
  assert(!JSON.stringify(failure).includes("fixture-sensitive"));
  assertEquals(failure.cause, undefined);
  const attempt = await providers.start({
    integrationID: "test",
    kind: "oauth",
    methodID: "browser",
  });
  assert(attempt);
  assertEquals(await attempt.status(), "pending");
  await providers.account({
    integrationID: "test",
    connectionID: "saved",
    kind: "remove",
  });
  assert(called.includes("DELETE /api/credential/saved"));
  generation.abort();
  native = new V2Client(service, 1000, new AbortController().signal, fetcher);
  const requests = called.length;
  await assertRejects(() => attempt.status());
  assertEquals(called.length, requests);
  assert(!called.includes("GET /api/credential"));
});

Deno.test("V2 contract provider attempts expire with the native generation without contacting the successor", async function contractProviderAttempt() {
  const generation = new AbortController();
  const time = { created: Date.now(), expires: Date.now() + 60_000 };
  let requests = 0;
  const service = {
    endpoint: { url: "http://127.0.0.1:1" },
  } as DiscoveredService;
  let client = new V2Client(service, 1000, generation.signal, (input, init) => {
    const request = new Request(input, init);
    requests++;
    return Promise.resolve(
      Response.json({
        data: request.method === "POST"
          ? {
            attemptID: "captured",
            url: "https://example.test",
            instructions: "Follow the link",
            mode: "code",
            time,
          }
          : { status: "pending", time },
      }),
    );
  });
  const providers = new V2Providers(() => client).contract();
  const call = { signal: new AbortController().signal };
  try {
    const { attemptID } = await providers.start!({
      kind: "oauth",
      integrationID: "test",
      methodID: "browser",
    }, call);
    assert(attemptID);
    assertEquals(
      (await providers.attempt!({ attemptID }, call)).state,
      "pending",
    );
    generation.abort();
    await client.join();
    client = new V2Client(service, 1000, call.signal, () => {
      requests++;
      throw new Error("Provider attempt crossed generations");
    });
    assertEquals(await providers.attempt!({ attemptID }, call), {
      state: "expired",
    });
    assertEquals(requests, 2);
  } finally {
    generation.abort();
    await client.join();
  }
});

Deno.test("Claude external connection only switches OpenCode credentials after confirmed login", async () => {
  let loggedIn = false;
  const requests: string[] = [];
  const native = new V2Client(
    { endpoint: { url: "http://127.0.0.1:1" } } as DiscoveredService,
    1000,
    new AbortController().signal,
    function fetchClaudeConnection(input, init) {
      const request = new Request(input, init);
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      assert(loggedIn);
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  );
  const providers = new V2Providers(() => native, {
    status: () =>
      Promise.resolve({
        code: loggedIn ? 0 : 1,
        stdout: JSON.stringify({ loggedIn }),
      }),
  });
  const connect = {
    kind: "external",
    integrationID: "claude-agent",
    methodID: "claude-login",
    directory: "/work",
  } as const;
  assertEquals(await providers.start({ ...connect, signIn: true }), null);
  await assertRejects(() => providers.start(connect), OperationFailure);
  assertEquals(requests, []);
  loggedIn = true;
  await providers.start(connect);
  assertEquals(requests, [
    "POST /api/integration/claude-agent/connect/external",
  ]);
});

Deno.test("OAuth labels record a method without displaying the marker or treating an external label as recorded", async () => {
  const controller = new AbortController();
  const integration = {
    id: "fixture",
    name: "Fixture",
    methods: [{ type: "oauth", id: "device", label: "Device code" }],
    connections: [
      { type: "credential", id: "one", label: "otk:device", method: "oauth" },
      {
        type: "credential",
        id: "two",
        label: "External account",
        method: "oauth",
      },
    ],
  };
  const writes: unknown[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "POST") {
      writes.push(await request.json());
      return Response.json({
        data: {
          attemptID: "fixture-attempt",
          url: "https://fixture.invalid/authorize",
          instructions: "Fixture sign-in",
          mode: "auto",
          time: { expires: Date.now() + 1000 },
        },
      });
    }
    if (request.method === "PATCH") {
      writes.push(await request.json());
      return new Response(null, { status: 204 });
    }
    switch (path) {
      case "/api/mcp":
        return Response.json({ data: [] });
      case "/api/integration":
        return Response.json({ data: [integration] });
      case "/api/integration/fixture":
        return Response.json({ data: integration });
      default:
        throw new Error(`Unexpected fixture route: ${path}`);
    }
  };
  const native = new V2Client(
    { endpoint: { url: "http://127.0.0.1:1" } } as DiscoveredService,
    1000,
    controller.signal,
    fetcher,
  );
  const providers = new V2Providers(() => native);
  const [{ connections }] = await providers.list({});
  assertEquals(connections, [
    {
      kind: "credential",
      id: "one",
      label: "Fixture",
      method: "oauth",
      recordedMethod: "device",
      needsAuth: false,
    },
    {
      kind: "credential",
      id: "two",
      label: "External account",
      method: "oauth",
      needsAuth: false,
    },
  ]);
  await providers.start({
    integrationID: "fixture",
    methodID: "device",
    kind: "oauth",
  });
  await providers.account({
    integrationID: "fixture",
    connectionID: "one",
    kind: "rename",
    label: "Named account",
  });
  assertEquals(writes, [
    { methodID: "device", label: "otk:device" },
    { label: "otk:device Named account" },
  ]);
  controller.abort();
});
