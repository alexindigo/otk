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
  PROVIDER_AUTH_PROBLEM,
  requestBudget,
} from "../acp.ts";
import { AcpError } from "../rpc.ts";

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

Deno.test("ACP negotiates only v1 with no client-side tool delegation", () => {
  assertEquals(initialize, {
    protocolVersion: 1,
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
  assertThrows(
    () => agentCapabilities({ protocolVersion: 2 }),
    Error,
    "ACP v1",
  );
  assertThrows(() => expectObject([]));
  assertThrows(() => expectText(null));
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
