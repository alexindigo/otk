// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  areas,
  browserOwnership,
  validateCollection,
} from "../../scripts/tests/selection.ts";
import map from "../browser/areas.json" with { type: "json" };
import {
  qualificationAreas,
  qualificationTags,
} from "../../scripts/tests/qualification-areas.ts";
import { sourceInventory } from "./analysis.ts";

Deno.test("collection recognizes every registered area", () => {
  assert(areas.length > 0);
  for (const area of areas) validateCollection([[`@${area}`]], []);
  for (const area of [...areas, "scale"]) {
    assert(qualificationAreas.has(area));
    assertEquals(qualificationTags([`@${area}`]), [`@${area}`]);
  }
  assertEquals(
    qualificationTags([
      "@not-a-registered-area",
      "@terminal.not-an-area",
      "@scales",
    ]),
    [],
  );
  assertEquals(qualificationTags([]), []);
});
Deno.test("collection and migration share the registered area owner", async () => {
  const collection = await Deno.readTextFile("scripts/tests/collect.ts");
  const migration = await Deno.readTextFile("scripts/tests/migration-audit.ts");
  assertStringIncludes(
    collection,
    'import { qualificationTags } from "./qualification-areas.ts";',
  );
  assertStringIncludes(collection, "qualificationTags(row.tags)");
  assertStringIncludes(
    migration,
    'import { qualificationAreas as areas } from "./qualification-areas.ts";',
  );
});

Deno.test("browser owner rows name real production owners and standard specs in their registered area", async () => {
  for (const { area, owners, specs } of map.browserOwners) {
    assert(areas.includes(area), area);
    assert(owners.length && specs.length, `${area}: empty owner/spec set`);
    assertEquals(new Set(owners).size, owners.length);
    assertEquals(new Set(specs).size, specs.length);
    for (const path of owners) {
      assert(
        /^(?:core|packages|web\/src)\/(?!.*\btests\/)[\w/-]+\.(?:tsx?|css)$/
          .test(path),
        path,
      );
      assert((await Deno.lstat(path)).isFile, path);
    }
    for (const path of specs) {
      assert(
        /^tests\/browser\/(?:behavior|contracts)\/[^/]+\/[^/]+\.spec\.ts$/
          .test(path) && path.split("/")[3] === area,
        path,
      );
      assert((await Deno.lstat(path)).isFile, path);
      assertStringIncludes(await Deno.readTextFile(path), `"@${area}"`, path);
    }
  }
});

Deno.test("right panel registration and rendering select the shared rail witness", () => {
  for (
    const owner of [
      "web/src/features.ts",
      "packages/ui/components/RightPanel.tsx",
      "packages/ui/components/RightPanel.css",
      "packages/ui/features/images.tsx",
    ]
  ) {
    assert(
      browserOwnership([owner]).some(({ specs }) =>
        specs.includes("tests/browser/contracts/sessions/panels.spec.ts")
      ),
      `${owner}: missing collapsed right rail consumer`,
    );
  }
});

Deno.test("Compact activation and transcript presentation select the redraw budget", () => {
  for (
    const owner of [
      "packages/client/commands.ts",
      "packages/client/session-actions.ts",
      "packages/ui/components/Palette.tsx",
      "packages/ui/components/ScrollRegion.tsx",
      "packages/ui/components/viewport.ts",
      "packages/ui/features/prompt/compact.ts",
    ]
  ) {
    assert(
      browserOwnership([owner]).some(({ specs }) =>
        specs.includes(
          "tests/browser/behavior/sessions/compaction-latency.spec.ts",
        )
      ),
      `${owner}: missing post-Compact redraw budget`,
    );
  }
});

Deno.test("composer picker and toolbar cover catalog, transport and roster owners", async () => {
  const readers = await sourceInventory({
    directories: ["packages/"],
    include: (path) =>
      /^packages\/harness(?:-[^/]+)?\/(?:[^/]+\/)*(?:directory-)?catalog(?:s|-[^/]+)?\.ts$/
        .test(path),
  });
  for (
    const path of [
      "core/features/catalogs.ts",
      "packages/client/connection.ts",
      "packages/client/directory-catalogs.ts",
      "packages/client/harnesses.ts",
      "packages/client/server-resources.ts",
      ...readers.keys(),
    ]
  ) {
    const specs = browserOwnership([path]).flatMap(({ specs }) => specs);
    for (const name of ["model-picker", "prompt-toolbar", "send-queue"]) {
      assert(
        specs.includes(`tests/browser/behavior/composer/${name}.spec.ts`),
        `${path}: missing ${name} consumer`,
      );
    }
  }
});

Deno.test("S18 create owners select the session and transport witnesses", () => {
  for (
    const owner of [
      "core/features/inbox.ts",
      "core/features/task-create.ts",
      "packages/client/task-actions.ts",
      "packages/client/task-navigation.ts",
    ]
  ) {
    const specs = new Set(
      browserOwnership([owner]).flatMap(({ specs }) => specs),
    );
    for (
      const spec of [
        "behavior/sessions/task-create.spec.ts",
        "behavior/sessions/task-members.spec.ts",
        "behavior/transport/operation-error-toasts.spec.ts",
        "behavior/transport/ownership.spec.ts",
        "behavior/transport/readiness.spec.ts",
        "contracts/transport/feedback.spec.ts",
      ]
    ) assert(specs.has(`tests/browser/${spec}`), `${owner}: missing ${spec}`);
  }
});

Deno.test("shared notice, trail, time and catalog owners select their browser witnesses", () => {
  const covers = (owners: string[], witnesses: string[]) => {
    for (const owner of owners) {
      const specs = new Set(
        browserOwnership([owner]).flatMap(({ specs }) => specs),
      );
      for (const spec of witnesses) {
        assert(specs.has(`tests/browser/${spec}`), `${owner}: missing ${spec}`);
      }
    }
  };
  covers([
    "packages/client/failures.ts",
    "packages/client/failure-features.ts",
    "packages/ui/shell/notifications.ts",
  ], [
    "contracts/composer/public-ui.spec.ts",
    "contracts/harness/public-ui.spec.ts",
    "contracts/menus/command-failure-labels.spec.ts",
    "contracts/menus/context-binding.spec.ts",
    "contracts/menus/dialog-feedback.spec.ts",
    "contracts/visual/shared-controls.spec.ts",
  ]);
  covers([
    "packages/client/task-navigation.ts",
    "packages/ui/components/TaskTrail.tsx",
    "packages/ui/components/TaskTrail.css",
  ], ["contracts/menus/overflow-intrinsic.spec.ts"]);
  covers([
    "packages/ui/components/MetaRow.tsx",
    "packages/ui/components/Subagents.tsx",
    "packages/ui/components/Subagents.css",
    "packages/ui/components/TimeValue.tsx",
  ], ["contracts/visual/time-units.spec.ts"]);
  covers([
    "packages/harness/directory-catalogs.ts",
    "packages/harness/catalog-files.ts",
    "packages/harness-opencode-v1/catalog-files.ts",
    "packages/client/directory-catalogs.ts",
  ], [
    "behavior/composer/catalog.spec.ts",
    "behavior/composer/mentions.spec.ts",
  ]);
});
