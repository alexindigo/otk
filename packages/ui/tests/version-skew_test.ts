// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  connectionState,
  serverReload,
} from "../components/connection-light.ts";

Deno.test("version skew is an expected updated state, never Connecting failed", () => {
  const connection = {
    label: "This server",
    status: "protocol mismatch" as const,
    harness: "connected" as const,
    error: "Reload after updating the client and sidecar together.",
    continuity: { kind: "updated", reason: "protocol" } as const,
  };
  assertEquals(connectionState(connection), "updated");
  assertEquals(
    serverReload(connection)?.tooltip,
    "OTK was updated - reload this page. Your drafts stay.",
  );
});
