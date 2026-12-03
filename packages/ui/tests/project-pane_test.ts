// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ProjectSelection } from "@otk/client";
import { createRoot, createSignal, flush, onCleanup } from "solid-js";
import { ProjectPaneScope } from "../shell/project-pane.ts";

function verify() {
  createRoot((dispose) => {
    const archived = { sidecarId: "local", directory: "/archive" };
    const other = { sidecarId: "local", directory: "/other" };
    const [project, setProject] = createSignal<ProjectSelection | undefined>(
      archived,
    );
    const reports: [string, readonly string[]][] = [];
    try {
      const pane: unknown = ProjectPaneScope({
        get when() {
          return project();
        },
        children: (owner) => {
          // Same lifetime as Discovered's onRows: cleanup reports to the old
          // checkout even though the render branch has already changed.
          const onRows = (keys: readonly string[]) =>
            reports.push([owner.directory, keys]);
          onCleanup(() => onRows([]));
          return owner.directory;
        },
      });
      if (typeof pane !== "function") {
        throw new Error("Expected a reactive pane");
      }
      assertEquals(pane(), "/archive");
      setProject(undefined);
      flush();
      assertEquals(pane(), undefined);
      assertEquals(reports, [["/archive", []]]);

      setProject(archived);
      flush();
      assertEquals(pane(), "/archive");
      setProject(other);
      flush();
      assertEquals(pane(), "/other");
      assertEquals(reports, [["/archive", []], ["/archive", []]]);
    } finally {
      dispose();
    }
  });
}

if (import.meta.main) {
  verify();
} else {
  Deno.test("a retiring project pane releases row demand for its own checkout", async () => {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    assertEquals(result.code, 0);
  });
}
