// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import type { OpenCodeClient } from "@opencode/client";
import type { ProviderStartInput } from "@otk/contract";
import { V2Client } from "../client.ts";
import type { DiscoveredService } from "../discovery.ts";
import {
  duplicateExternalCredentials,
  externalReferenceIsSingleton,
  reconciledExternalLabel,
  V2Providers,
} from "../providers.ts";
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
        methods: [claudeMethod],
        connections: [externalCredential("external", "Tool")],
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

type Integration = Awaited<
  ReturnType<OpenCodeClient["integration"]["get"]>
>["data"];
type ConnectPayload = Omit<
  Parameters<OpenCodeClient["integration"]["connect"]["external"]>[0],
  "integrationID" | "location"
>;

const claudeMethod = {
  type: "external",
  id: "claude-login",
  label: "Claude login",
} as const;

function externalCredential(id: string, label: string) {
  return { type: "credential", method: "external", id, label } as const;
}

function externalConnectFixture({
  id = "claude-agent",
  name = "Claude Agent",
  methodID = claudeMethod.id,
  methods = [{ ...claudeMethod, id: methodID }],
  initial = [],
  fail,
}: {
  id?: string;
  name?: string;
  methodID?: string;
  methods?: Integration["methods"];
  initial?: Integration["connections"];
  fail?: "before" | "after" | "remove";
} = {}) {
  let connections = [...initial];
  const requests: string[] = [];
  const posts: ConnectPayload[] = [];
  let changes = 0;
  let reads = 0;
  const integrationPath = `/api/integration/${id}`;
  const native = new V2Client(
    { endpoint: { url: "http://127.0.0.1:1" } } as DiscoveredService,
    1000,
    new AbortController().signal,
    async function fetchExternalConnection(input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      requests.push(route);
      if (route === `GET ${integrationPath}`) {
        assertEquals(url.searchParams.get("location[directory]"), "/work");
        const phase = reads++ === 0 ? "before" : "after";
        if (fail === phase) return new Response(null, { status: 503 });
        return Response.json({ data: { id, name, methods, connections } });
      }
      if (route === `POST ${integrationPath}/connect/external`) {
        const post = await request.json() as ConnectPayload;
        posts.push(post);
        connections.unshift(
          externalCredential("fresh", post.label ?? `${name} (default)`),
        );
        return new Response(null, { status: 204 });
      }
      if (request.method === "DELETE") {
        if (fail === "remove") return new Response(null, { status: 503 });
        const credentialID = url.pathname.split("/").at(-1);
        connections = connections.filter((row) =>
          row.type !== "credential" || row.id !== credentialID
        );
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fixture route: ${route}`);
    },
  );
  const providers = new V2Providers(() => native, undefined, undefined, {
    snapshot: () => undefined,
    refresh: () => undefined,
    verify: () => Promise.resolve("signed-in"),
    retire: () => {},
  });
  providers.observe(() => changes++);
  return {
    connect(answer?: ProviderStartInput["answer"]) {
      return providers.start({
        directory: "/work",
        integrationID: id,
        kind: "external",
        methodID,
        answer,
      });
    },
    requests,
    posts,
    get connections() {
      return connections;
    },
    get changes() {
      return changes;
    },
  };
}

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
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      assert(loggedIn);
      if (request.method === "GET") {
        return Promise.resolve(Response.json({
          data: {
            name: "Claude Agent",
            methods: [claudeMethod],
            connections: [],
          },
        }));
      }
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
    "GET /api/integration/claude-agent",
    "POST /api/integration/claude-agent/connect/external",
    "GET /api/integration/claude-agent",
  ]);
});

Deno.test("externalReferenceIsSingleton matches only one unparameterized external method", () => {
  const integration = { methods: [{ type: "key" } as const, claudeMethod] };
  assert(externalReferenceIsSingleton(integration, "claude-login", undefined));
  assert(externalReferenceIsSingleton(integration, "claude-login", {}));
  assert(!externalReferenceIsSingleton(integration, "different", undefined));
  assert(!externalReferenceIsSingleton({ methods: [] }, "claude-login", {}));
});

Deno.test("reconciledExternalLabel distinguishes automatic, custom and occupied labels", () => {
  const name = "Agent (work)";
  const occupied = {
    type: "credential",
    method: "key",
    id: "key",
    label: name,
  } as const;
  assertEquals(reconciledExternalLabel(name, []), name);
  assertEquals(
    reconciledExternalLabel(name, [
      externalCredential("active", `${name} 12`),
      occupied,
    ]),
    `${name} 2`,
  );
  assertEquals(
    reconciledExternalLabel(name, [externalCredential("active", `${name} 0`)]),
    `${name} 0`,
  );
});

Deno.test("duplicateExternalCredentials keeps the active external reference and refuses cleanup behind a non-external active row", () => {
  const active = externalCredential("active", "Current");
  const duplicate = externalCredential("old", "Old");
  const environment = { type: "env", name: "TEST_API_KEY" } as const;
  assertEquals(duplicateExternalCredentials([active, environment, duplicate]), [
    duplicate,
  ]);
  assertEquals(duplicateExternalCredentials([environment, active]), []);
  assertEquals(duplicateExternalCredentials([]), []);
});

Deno.test("external reconnect replaces a single existing Claude reference", async () => {
  const f = externalConnectFixture({
    initial: [externalCredential("old", "Claude Agent")],
  });
  assertEquals(await f.connect(), null);
  assertEquals(f.connections, [externalCredential("fresh", "Claude Agent")]);
  assertEquals(f.posts, [{ methodID: "claude-login", label: "Claude Agent" }]);
  assertEquals(f.requests, [
    "GET /api/integration/claude-agent",
    "POST /api/integration/claude-agent/connect/external",
    "GET /api/integration/claude-agent",
    "DELETE /api/credential/old",
  ]);
});

Deno.test("external reconnect heals numbered Claude duplicates back to the default label", async () => {
  const f = externalConnectFixture({
    initial: [
      externalCredential("active", "Claude Agent 2"),
      externalCredential("old", "Claude Agent"),
    ],
  });
  await f.connect();
  assertEquals(f.connections, [externalCredential("fresh", "Claude Agent")]);
  assertEquals(f.posts, [{ methodID: "claude-login", label: "Claude Agent" }]);
});

Deno.test("external reconnect preserves the customized active label", async () => {
  const f = externalConnectFixture({
    initial: [
      externalCredential("custom", "My Work Claude"),
      externalCredential("old", "Claude Agent"),
    ],
  });
  await f.connect();
  assertEquals(f.connections, [externalCredential("fresh", "My Work Claude")]);
  assertEquals(f.posts, [{
    methodID: "claude-login",
    label: "My Work Claude",
  }]);
});

Deno.test("structural singleton detection applies to other integrations and avoids surviving label collisions", async () => {
  const name = "Fixture Agent";
  const key = {
    type: "credential",
    method: "key",
    id: "key",
    label: name,
  } as const;
  const oauth = {
    type: "credential",
    method: "oauth",
    id: "oauth",
    label: `${name} 2`,
  } as const;
  const env = { type: "env", name: "TEST_API_KEY" } as const;
  const f = externalConnectFixture({
    id: "fixture-agent",
    name,
    methodID: "login",
    initial: [externalCredential("old", `${name} 3`), key, oauth, env],
  });
  await f.connect();
  assertEquals(f.connections, [
    externalCredential("fresh", `${name} 3`),
    key,
    oauth,
    env,
  ]);
  assertEquals(f.posts, [{ methodID: "login", label: `${name} 3` }]);
});

Deno.test("external connect leaves parameterized or ambiguous references alone", async (t) => {
  const variants: {
    name: string;
    methods: Integration["methods"];
    answer?: ProviderStartInput["answer"];
  }[] = [
    {
      name: "multiple external methods",
      methods: [claudeMethod, { ...claudeMethod, id: "second" }],
    },
    {
      name: "external method with form fields",
      methods: [{ ...claudeMethod, form: [{ type: "string", key: "tenant" }] }],
    },
    {
      name: "non-empty answer",
      methods: [claudeMethod],
      answer: { tenant: "test" },
    },
  ];
  for (const { name, methods, answer } of variants) {
    await t.step(name, async () => {
      const old = externalCredential("old", "Claude Agent");
      const f = externalConnectFixture({ initial: [old], methods });
      await f.connect(answer);
      assertEquals(f.connections, [
        externalCredential("fresh", "Claude Agent (default)"),
        old,
      ]);
      assertEquals(f.posts, [{
        methodID: "claude-login",
        ...(answer ? { answer } : {}),
      }]);
      assertEquals(f.requests, [
        "GET /api/integration/claude-agent",
        "POST /api/integration/claude-agent/connect/external",
      ]);
    });
  }
});

Deno.test("external connect acknowledges success and notifies after either cleanup failure", async (t) => {
  for (const fail of ["after", "remove"] as const) {
    await t.step(fail, async () => {
      const old = externalCredential("old", "Claude Agent");
      const f = externalConnectFixture({ initial: [old], fail });
      assertEquals(await f.connect(), null);
      assertEquals(f.connections, [
        externalCredential("fresh", "Claude Agent"),
        old,
      ]);
      assertEquals(f.changes, 1);
      assertEquals(f.requests, [
        "GET /api/integration/claude-agent",
        "POST /api/integration/claude-agent/connect/external",
        "GET /api/integration/claude-agent",
        ...(fail === "remove" ? ["DELETE /api/credential/old"] : []),
      ]);
    });
  }
});

Deno.test("external connect stops before mutation if the initial inventory fails", async () => {
  const f = externalConnectFixture({ fail: "before" });
  await assertRejects(() => f.connect(), OperationFailure);
  assertEquals(f.requests, ["GET /api/integration/claude-agent"]);
  assertEquals(f.changes, 0);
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
