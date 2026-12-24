// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { RequestLifetimes } from "@otk/client";
import type { PermissionRequest } from "@otk/protocol";
import { createMemo, createRoot, flush } from "solid-js";
import { createActivePermissions } from "../state/shell.ts";

const permission: PermissionRequest = {
  id: "perm-1",
  sessionID: "child",
  kind: "bash",
  title: "Run check",
  detail: { kind: "bash", command: "deno check" },
  patterns: ["deno check"],
  alwaysPatterns: [],
  options: [],
  time: 1,
};

function verifyActivePermissions() {
  const attention = new RequestLifetimes();
  const active = createActivePermissions(
    () => attention,
    (_sidecar, id) =>
      id === "child"
        ? ({ id: "child", parentID: "parent" } as never)
        : undefined,
  );
  const target = { sidecarId: "local", sessionID: "parent" };
  const ids = createMemo(() => active(target).map((item) => item.id));
  flush();
  assertEquals(ids(), []);

  // Arrival triggers reactive update.
  attention.receive({ op: "permission.upsert", request: permission });
  flush();
  assertEquals(ids(), ["perm-1"]);

  // Dismissing the dock (presentation = true) MUST NOT hide tool-waiting state.
  attention.dismiss("permission", permission.id);
  flush();
  assertEquals(
    attention.permissions(
      "parent",
      (id) => id === "child" ? { id: "child", parentID: "parent" } : undefined,
      true,
    ),
    [],
  );
  assertEquals(ids(), ["perm-1"]);

  // Settlement triggers reactive removal.
  attention.receive({
    op: "permission.remove",
    requestID: permission.id,
    sessionID: permission.sessionID,
  });
  flush();
  assertEquals(ids(), []);
}

if (import.meta.main) {
  createRoot((dispose) => {
    try {
      verifyActivePermissions();
    } finally {
      dispose();
    }
  });
} else {
  Deno.test("createActivePermissions is reactive across arrival/settlement and keeps dismissed permissions active", async () => {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
