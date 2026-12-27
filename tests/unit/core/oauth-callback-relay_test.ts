// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { OperationFailure, type ProviderAttemptState } from "@otk/protocol";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "@otk/store";
import {
  deliverLoopbackCallback,
  loopbackRedirectTarget,
  validateLoopbackCallbackUrl,
} from "../../../core/features/oauth-callback-relay.ts";
import { registerProviders } from "../../../core/features/providers.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";

const authUrl = (redirectUri: string) =>
  `https://auth.example.test/authorize?client_id=otk&redirect_uri=${
    encodeURIComponent(redirectUri)
  }`;

Deno.test("loopbackRedirectTarget accepts strict loopback redirect_uri values and rejects non-loopback or malformed URLs", () => {
  assertEquals(
    loopbackRedirectTarget(authUrl("http://localhost:1455/auth/callback")),
    {
      protocol: "http:",
      host: "localhost",
      port: 1455,
      pathname: "/auth/callback",
    },
  );
  assertEquals(
    loopbackRedirectTarget(authUrl("http://127.0.0.1:8080/cb")),
    { protocol: "http:", host: "127.0.0.1", port: 8080, pathname: "/cb" },
  );
  assertEquals(
    loopbackRedirectTarget(authUrl("https://[::1]/oauth/return")),
    { protocol: "https:", host: "::1", port: 443, pathname: "/oauth/return" },
  );
  assertEquals(
    loopbackRedirectTarget(authUrl("http://localhost/callback")),
    { protocol: "http:", host: "localhost", port: 80, pathname: "/callback" },
  );
  for (
    const rejected of [
      "https://auth.example.test/device",
      "not-a-url",
      authUrl("not-a-redirect"),
      authUrl("https://example.com/auth/callback"),
      authUrl("http://127.0.0.2:1455/auth/callback"),
      authUrl("http://0.0.0.0:1455/auth/callback"),
      authUrl("http://169.254.169.254/latest/meta-data"),
      authUrl("http://localhost.evil.test:1455/auth/callback"),
      authUrl("http://user:pass@localhost:1455/auth/callback"),
      authUrl("javascript:alert(1)"),
      authUrl("file:///etc/passwd"),
    ]
  ) {
    assertEquals(loopbackRedirectTarget(rejected), undefined, rejected);
  }
});

Deno.test("validateLoopbackCallbackUrl enforces strict loopback host, exact port, exact path, and protocol", () => {
  const auth = authUrl("http://localhost:1455/auth/callback");
  const valid = validateLoopbackCallbackUrl(
    auth,
    "  http://localhost:1455/auth/callback?code=abc&state=xyz#frag  ",
  );
  assertEquals(valid.port, 1455);
  assertEquals(valid.pathname, "/auth/callback");
  assertEquals(valid.search, "?code=abc&state=xyz");

  const ipv4Alias = validateLoopbackCallbackUrl(
    auth,
    "http://127.0.0.1:1455/auth/callback?code=v4",
  );
  assertEquals(ipv4Alias.search, "?code=v4");

  const ipv6Alias = validateLoopbackCallbackUrl(
    auth,
    "http://[::1]:1455/auth/callback?code=v6",
  );
  assertEquals(ipv6Alias.search, "?code=v6");

  for (
    const bad of [
      "",
      "   ",
      "code-without-url",
      "http://evil.test:1455/auth/callback?code=1",
      "http://169.254.169.254:1455/auth/callback?code=1",
      "http://127.0.0.2:1455/auth/callback?code=1",
      "http://localhost:9999/auth/callback?code=1",
      "http://localhost:1455/other/path?code=1",
      "http://localhost:1455/auth/callback/../admin?code=1",
      "https://localhost:1455/auth/callback?code=1",
      "http://user:pass@localhost:1455/auth/callback?code=1",
      "file:///auth/callback",
    ]
  ) {
    assertThrows(
      () => validateLoopbackCallbackUrl(auth, bad),
      OperationFailure,
      undefined,
      bad,
    );
  }

  assertThrows(
    () =>
      validateLoopbackCallbackUrl(
        "https://auth.example.test/device",
        "http://localhost:1455/auth/callback?code=1",
      ),
    OperationFailure,
  );
});

Deno.test("deliverLoopbackCallback sends manual-redirect GET to 127.0.0.1 and falls back to [::1] on refusal", async () => {
  const auth = authUrl("http://localhost:1455/auth/callback");
  const pasted = "http://localhost:1455/auth/callback?code=ok&state=s1";
  const calls: { url: string; init?: RequestInit }[] = [];

  await deliverLoopbackCallback(auth, pasted, (input, init) => {
    calls.push({ url: String(input), init });
    return Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: "https://external.invalid/done" },
      }),
    );
  });
  assertEquals(calls.length, 1);
  assertEquals(
    calls[0].url,
    "http://127.0.0.1:1455/auth/callback?code=ok&state=s1",
  );
  assertEquals(calls[0].init?.method, "GET");
  assertEquals(calls[0].init?.redirect, "manual");

  const fallbackCalls: string[] = [];
  await deliverLoopbackCallback(auth, pasted, (input) => {
    const url = String(input);
    fallbackCalls.push(url);
    if (url.includes("127.0.0.1")) {
      return Promise.reject(new TypeError("Connection refused"));
    }
    return Promise.resolve(new Response("ok", { status: 200 }));
  });
  assertEquals(fallbackCalls, [
    "http://127.0.0.1:1455/auth/callback?code=ok&state=s1",
    "http://[::1]:1455/auth/callback?code=ok&state=s1",
  ]);

  await assertRejects(
    () =>
      deliverLoopbackCallback(
        auth,
        pasted,
        () => Promise.resolve(new Response("bad state", { status: 400 })),
      ),
    OperationFailure,
  );

  await assertRejects(
    () =>
      deliverLoopbackCallback(
        auth,
        pasted,
        () => Promise.reject(new TypeError("Connection refused")),
      ),
    OperationFailure,
  );

  const aborted = new AbortController();
  aborted.abort(new DOMException("Aborted", "AbortError"));
  let attempted = 0;
  await assertRejects(() =>
    deliverLoopbackCallback(
      auth,
      pasted,
      () => {
        attempted++;
        return Promise.resolve(new Response("ok"));
      },
      aborted.signal,
    )
  );
  assertEquals(attempted, 0);
});

test("providers.start advertises paste for loopback auto OAuth and providers.complete delivers without calling native complete", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  let received: string | undefined;
  let state: ProviderAttemptState = "pending";
  let nativeCompleteCalls = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req) => {
      received = `${new URL(req.url).pathname}${new URL(req.url).search}`;
      state = "complete";
      return new Response("Accepted", { status: 200 });
    },
  );
  const { port } = server.addr;
  const backend = stub({
    providers: {
      list: () => Promise.resolve([]),
      observe: () => () => {},
      account: () => Promise.resolve(),
      start: (input) => {
        const control = new AbortController();
        const url = input.kind === "oauth" && input.methodID === "loopback"
          ? authUrl(`http://localhost:${port}/auth/callback`)
          : "https://auth.example.test/device";
        return Promise.resolve({
          info: {
            kind: "oauth",
            mode: "auto",
            url,
            instructions: "Sign in",
            expires: Date.now() + 30_000,
          },
          signal: control.signal,
          status: () => Promise.resolve(state),
          complete: () => {
            nativeCompleteCalls++;
            return Promise.resolve();
          },
          cancel: () => {
            control.abort();
            return Promise.resolve();
          },
        });
      },
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, backend);
  const rpc = new RpcRegistry(backend, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerProviders(rpc, backend);
  const deferred = new Set<() => void>();
  const request = {
    id: "socket",
    signal: new AbortController().signal,
    defer(release: () => void) {
      deferred.add(release);
      return () => deferred.delete(release);
    },
  };
  try {
    const started = await rpc.dispatch("providers.start", {
      instance: "host",
      integrationID: "openai",
      kind: "oauth",
      methodID: "loopback",
    }, request) as { id: string; info: { kind: string; paste?: true } };
    assertEquals(started.info.paste, true);

    await assertRejects(
      () =>
        rpc.dispatch("providers.complete", {
          id: started.id,
          code: `http://evil.test:${port}/auth/callback?code=bad`,
        }),
      OperationFailure,
    );
    assertEquals(received, undefined);

    await rpc.dispatch("providers.complete", {
      id: started.id,
      code: `http://localhost:${port}/auth/callback?code=remote-ok&state=xyz`,
    });
    assertEquals(received, "/auth/callback?code=remote-ok&state=xyz");
    assertEquals(nativeCompleteCalls, 0);
    assertEquals(
      await rpc.dispatch("providers.status", { id: started.id }),
      "complete",
    );

    const device = await rpc.dispatch("providers.start", {
      instance: "host",
      integrationID: "openai",
      kind: "oauth",
      methodID: "device",
    }, request) as { id: string; info: { kind: string; paste?: true } };
    assert(!device.info.paste);
    await assertRejects(
      () =>
        rpc.dispatch("providers.complete", {
          id: device.id,
          code: "http://localhost:1455/auth/callback?code=nope",
        }),
      OperationFailure,
    );
  } finally {
    for (const release of deferred) release();
    await server.shutdown();
    await db.close();
  }
});
