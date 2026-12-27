// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  connectionGeneration,
  createSidecars,
  onBrowserStorageUnavailable,
} from "@otk/client";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";

Deno.test("sidecars retain the local server when browser storage's property getter throws", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("Blocked", "SecurityError");
    },
  });
  try {
    const sidecars = createSidecars(() => {}, {
      connection: { api: new URL("http://127.0.0.1:1502/api") },
    });
    try {
      assertEquals(sidecars.state.list.map((s) => s.id), ["local"]);
    } finally {
      sidecars.stop();
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

Deno.test("a failed save of the server list is reported to the servers' environment", async () => {
  const environment = manualEnvironment();
  environment.areas.localStorage.setItem(
    "otk.sidecars",
    JSON.stringify([
      { id: "remote", label: "Remote", baseUrl: "http://remote.test" },
    ]),
  );
  environment.areas.localStorage.setItem = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  const lost: string[] = [];
  onBrowserStorageUnavailable((area) => lost.push(area), environment);
  // No storage given: the servers use their environment's own area.
  const sidecars = createSidecars(() => {}, {
    connection: { api: new URL("http://127.0.0.1:1502/api"), environment },
  });
  try {
    assertEquals(sidecars.state.list.map((s) => s.id), ["local", "remote"]);
    assertEquals(lost, []);
    sidecars.remove("remote");
    await Promise.resolve(); // the save follows the removal
    assertEquals(sidecars.state.list.map((s) => s.id), ["local"]);
    assertEquals(lost, ["localStorage"]);
  } finally {
    sidecars.stop();
  }
});

Deno.test("a connection keeps one generation from its welcome until it is settled", () => {
  const before = { status: "connecting" as const, connectionVersion: 1 };
  assertEquals(connectionGeneration({ status: "connecting" }), 0);
  assertEquals(connectionGeneration(before), 1);
  assertEquals(connectionGeneration({ ...before, attaching: true }), 2);
  assertEquals(
    connectionGeneration({ status: "connected", connectionVersion: 2 }),
    2,
  );
});
