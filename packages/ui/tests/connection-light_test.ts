// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ServerContinuity } from "@otk/client";
import {
  CONNECTION_STATES,
  connectionFeedback,
  type ConnectionInput,
  connectionLabel,
  connectionState,
} from "../components/connection-light.ts";

Deno.test("the footer offers the same Reload for update, outage and refusal", () => {
  let reloads = 0;
  const cases: ServerContinuity[] = [
    { kind: "updated" },
    {
      kind: "live",
      outage: { since: 1, check: { kind: "back", attempts: 1 } },
    },
    {
      kind: "away",
      since: 1,
      refused: "Still unreachable. Page not reloaded.",
    },
  ];
  for (const continuity of cases) {
    const state = {
      label: "This server",
      id: "local",
      status: "reconnecting",
      harness: "connected",
      continuity,
    } as const;
    const feedback = connectionFeedback(state, () => reloads++);
    assertEquals(feedback?.text, "Reload available");
    assertEquals(feedback?.failure, undefined);
    assertEquals(feedback?.action?.label, "Reload");
    feedback?.action?.run();
  }
  assertEquals(reloads, cases.length);
  const outage = { kind: "unreachable", since: 1 } as const;
  assertEquals(
    connectionFeedback({
      ...healthy,
      status: "reconnecting",
      continuity: {
        ...outage,
        outage: {
          since: 1,
          check: {
            kind: "waiting",
            nextCheckAt: 1000,
            waitMs: 1000,
            attempts: 0,
          },
        },
      },
    })?.text,
    "Checking connection...",
  );
  assertEquals(
    connectionFeedback({
      ...healthy,
      status: "reconnecting",
      continuity: outage,
    })?.text,
    "Reconnecting to OTK...",
  );
});

const healthy: ConnectionInput = {
  label: "This server",
  status: "connected",
  harness: "connected",
};
Deno.test("connection notice presents reconnecting as information and clears when connected", () => {
  assertEquals(connectionFeedback({ ...healthy, status: "reconnecting" }), {
    kind: "info",
    text: "Reconnecting to OTK...",
  });
  assertEquals(connectionFeedback(healthy), undefined);
  const invalid = connectionFeedback({
    ...healthy,
    status: "reconnecting",
    error: "Invalid OTK request reference",
  });
  assertEquals(invalid?.kind, "info");
  assertEquals(invalid?.failure, undefined);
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
    "retry",
    "check",
    "loading",
    "retry",
    "circle",
    "cross",
  ]);
});
