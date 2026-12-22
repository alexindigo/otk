// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  AdapterFailure,
  agentCapabilities,
  expectObject,
  expectText,
  initialize,
  isProviderAuthError,
  isSessionNotFoundError,
  nativeFailure,
  object,
  PROVIDER_AUTH_PROBLEM,
  requestBudget,
} from "../acp.ts";
import { AcpError } from "../rpc.ts";
import { directory, fake, fixture, id } from "./fixture.ts";

Deno.test("ACP cold operations use the cold request budget", () => {
  for (
    const method of [
      "initialize",
      "session/new",
      "session/resume",
      "session/load",
    ]
  ) {
    assertEquals(requestBudget(method, 3, 9), 9, method);
  }
  for (const method of ["session/list", "session/set_config_option", "other"]) {
    assertEquals(requestBudget(method, 3, 9), 3, method);
  }
});

Deno.test("ACP advertises v1 and recognizes positive safe integer protocol versions", () => {
  assertEquals<unknown>(initialize, {
    protocolVersion: 1,
    clientInfo: { name: "otk", version: "0.1.0" },
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });
  assertEquals(
    agentCapabilities({
      protocolVersion: 1,
      agentInfo: { version: "1.5.25" },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { list: {}, resume: {} },
        promptCapabilities: { image: true },
      },
    }),
    {
      version: "1.5.25",
      list: true,
      load: true,
      resume: true,
      close: false,
      image: true,
    },
  );
  for (const protocolVersion of [2, Number.MAX_SAFE_INTEGER]) {
    assertEquals(agentCapabilities({ protocolVersion }).version, "unknown");
  }
  for (
    const protocolVersion of [
      undefined,
      null,
      0,
      -1,
      1.5,
      "2",
      Infinity,
      2 ** 53,
    ]
  ) {
    assertThrows(
      () => agentCapabilities({ protocolVersion }),
      AdapterFailure,
      "invalid ACP protocol version",
    );
  }
  assertThrows(() => expectObject([]));
  assertThrows(() => expectText(null));
});

Deno.test("ACP sends client identity and logs a newer version once for each peer", async () => {
  const clients: unknown[] = [];
  const peer = fake(false, {
    protocolVersion: 2,
    beforeRequest(method, params) {
      if (method === "initialize") clients.push(object(params)?.clientInfo);
      return Promise.resolve();
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    const expectedLog = "Negotiated Antigravity ACP protocol v2.";
    assertEquals(f.logs, [expectedLog]);
    await f.adapter.core.createSession({ directory });
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "protocol",
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(f.logs, [expectedLog]);
    await f.adapter.core.listMessages(id, {});
    assertEquals(f.logs, [expectedLog, expectedLog]);
    assertEquals(clients, [
      { name: "otk", version: "0.1.0" },
      { name: "otk", version: "0.1.0" },
    ]);
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP auth failure reuses native provider rejection for both reads and writes", () => {
  for (const dispatched of [false, true]) {
    const failure = nativeFailure(new AcpError(-32000), dispatched);
    assertEquals(failure.outcome, "rejected");
    assertEquals(failure.code, "provider-auth");
    assertEquals(failure.cause, undefined);
    assertEquals(JSON.stringify(failure).includes("ProviderAuthError"), false);
    assertEquals(
      failure.text,
      "Sign in to Antigravity in Settings > Providers",
    );
  }
  assertEquals(nativeFailure(new Error("lost"), false).outcome, "unavailable");
  assertEquals(nativeFailure(new Error("lost"), true).outcome, "unknown");
  assertEquals(nativeFailure(new AcpError(-32602), true).outcome, "rejected");
  assertEquals(isProviderAuthError(new AcpError(-32000)), true);
  assertEquals(
    isProviderAuthError(new AdapterFailure("provider-auth", "sign in")),
    true,
  );
  assertEquals(isProviderAuthError(new AcpError(-32602)), false);
  assertEquals(isSessionNotFoundError(new AcpError(-32002)), true);
  assertEquals(isSessionNotFoundError(new AcpError(-32000)), false);
  assertEquals(isSessionNotFoundError(new Error("missing")), false);
  assertEquals(PROVIDER_AUTH_PROBLEM.outcome, "unavailable");
  assertEquals(PROVIDER_AUTH_PROBLEM.code, "provider-auth");
});

Deno.test("ACP treats the classified no-browser response as provider authentication unavailable", () => {
  const signIn = new AcpError(-32603, "sign-in");
  const internal = new AcpError(-32603);
  assertEquals(isProviderAuthError(signIn), true);
  assertEquals(isProviderAuthError(internal), false);
  for (const dispatched of [false, true]) {
    const failure = nativeFailure(signIn, dispatched);
    assertEquals(failure.code, "provider-auth");
    assertEquals(failure.outcome, "unavailable");
    assertEquals(failure.text, PROVIDER_AUTH_PROBLEM.text);
  }
  assertEquals(nativeFailure(internal, true).code, "native.unknown");
});
