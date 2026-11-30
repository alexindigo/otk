// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ServerContinuity } from "@otk/client";
import {
  CONNECTION_STATES,
  type ConnectionInput,
  connectionLabel,
  connectionState,
  serverReload,
} from "../components/connection-light.ts";

Deno.test("the footer borrows its lamp and action from the same outage", () => {
  const state = (continuity: ServerContinuity): ConnectionInput => ({
    ...healthy,
    status: "reconnecting",
    continuity,
  });
  const outage = { kind: "unreachable", since: 1 } as const;
  const waiting = state({
    ...outage,
    outage: {
      since: 1,
      check: { kind: "waiting", nextCheckAt: 1000, waitMs: 1000, attempts: 0 },
    },
  });
  const back = state({
    ...outage,
    outage: { since: 1, check: { kind: "back", attempts: 1 } },
  });
  assertEquals(serverReload(waiting), {
    label: "Check now",
    ready: false,
    tooltip: "Can't reach OTK - check now.",
  });
  assertEquals(connectionState(waiting), "reconnecting");
  assertEquals(serverReload(back), {
    label: "Reload",
    ready: true,
    tooltip: "OTK is back - reload this page. Your drafts stay.",
  });
  assertEquals(connectionState(back), "reachable");
  assertEquals(
    serverReload(state({ kind: "updated", reason: "protocol" }))?.ready,
    true,
  );
  assertEquals(
    serverReload(state({ kind: "away", since: 1, refused: "Still offline" }))
      ?.label,
    "Reload",
  );
  assertEquals(serverReload(state(outage)), undefined);
});

const healthy: ConnectionInput = {
  label: "This server",
  status: "connected",
  harness: "connected",
};
Deno.test("ordinary reconnecting and connection errors do not offer Reload", () => {
  assertEquals(serverReload(healthy), undefined);
  assertEquals(serverReload({ ...healthy, status: "reconnecting" }), undefined);
  assertEquals(
    serverReload({ ...healthy, error: "Invalid OTK request reference" }),
    undefined,
  );
});
Deno.test("connection health requires both links and gives failures precedence over a stale connected status", () => {
  assertEquals(connectionState(healthy), "connected");
  assertEquals(connectionState(), "disconnected");
  for (const status of ["connecting", "reconnecting"] as const) {
    assertEquals(connectionState({ ...healthy, status }), status);
    assertEquals(connectionState({ ...healthy, harness: status }), status);
  }
  for (
    const status of [
      "login required",
      "setup required",
    ] as const
  ) {
    assertEquals(connectionState({ ...healthy, status }), "error");
  }
  assertEquals(
    connectionState({ ...healthy, error: "Lost transport" }),
    "error",
  );
  assertEquals(
    connectionState({ ...healthy, status: "reconnecting", error: "Refused" }),
    "error",
  );
  assertEquals(
    connectionState({
      ...healthy,
      status: "connecting",
      harness: "reconnecting",
    }),
    "reconnecting",
  );
});
Deno.test("connection descriptions retain both links without repeating operation failure copy", () => {
  assertEquals(
    connectionLabel(healthy),
    "This server: connected; agent service connected",
  );
  assertEquals(
    connectionLabel({ ...healthy, harness: "reconnecting", error: "Closed" }),
    "This server: connected; agent service reconnecting",
  );
  assertEquals(connectionLabel(), "Disconnected");
  assertEquals(Object.values(CONNECTION_STATES).map((s) => s.shape), [
    "reload",
    "check",
    "half-disc",
    "loading",
    "retry",
    "circle",
    "cross",
  ]);
});
