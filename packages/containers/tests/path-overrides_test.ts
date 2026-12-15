// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  applyPathOverrides,
  editPathOverrides,
  effectiveContainerPaths,
  mergePathOverrides,
} from "../path-overrides.ts";

const base = { mounts: ["~/Projects", "~/Builds"], shared: [], readonly: [] };

Deno.test("path overrides add and remove, retaining provenance for redundant overrides", () => {
  const overrides = editPathOverrides([], {
    field: "mounts",
    add: ["~/Extra", "~/Projects"],
    remove: ["~/Builds", "~/Gone"],
  });
  assertEquals(applyPathOverrides(base, overrides).mounts, [
    "~/Projects",
    "~/Extra",
  ]);
  assertEquals(base.mounts, ["~/Projects", "~/Builds"]);
  assertEquals(effectiveContainerPaths(base, overrides), [
    {
      field: "mounts",
      path: "~/Projects",
      source: "template",
      redundant: "already-in-template",
    },
    {
      field: "mounts",
      path: "~/Builds",
      source: "template",
      removedFromTemplate: true,
    },
    { field: "mounts", path: "~/Extra", source: "instance-add" },
    {
      field: "mounts",
      path: "~/Gone",
      source: "template",
      removedFromTemplate: true,
      redundant: "not-in-template",
    },
  ]);
  const restored = editPathOverrides(overrides, {
    field: "mounts",
    add: ["~/Builds"],
    remove: ["~/Extra"],
  });
  assertEquals(applyPathOverrides(base, restored).mounts, base.mounts);
});

Deno.test("path overrides reject empty mounts and cross-list duplicates, including aliases", () => {
  assertThrows(
    () =>
      applyPathOverrides(
        base,
        editPathOverrides([], { field: "mounts", remove: base.mounts }),
      ),
    Error,
    "at least one",
  );
  const normalize = (path: string) => path.replace(/^~\//, "/home/example/");
  assertThrows(
    () =>
      applyPathOverrides(
        base,
        editPathOverrides([], {
          field: "readonly",
          add: ["/home/example/Projects"],
        }),
        normalize,
      ),
    Error,
    "Duplicate bind path",
  );
});

Deno.test("materialization copies prior overrides; explicit pending defaults win for the new profile", () => {
  const a = editPathOverrides([], { field: "shared", add: ["~/Work"] });
  const defaults = editPathOverrides([], {
    field: "shared",
    remove: ["~/Work"],
  });
  const b = mergePathOverrides(a, defaults);
  assertEquals(a[0].op, "add");
  assertEquals(b[0].op, "remove");
  assertEquals(mergePathOverrides(a, []), a);
});
