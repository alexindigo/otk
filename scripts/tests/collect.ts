// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { type Quarantine, validateQuarantine } from "./report.ts";
import { qualificationTags } from "./qualification-areas.ts";
import entries from "../../tests/browser/quarantine.json" with { type: "json" };
import scenes from "../../tests/browser/visual/scenes.json" with {
  type: "json",
};
const version = Deno.args[0];
if (!version || version !== Deno.env.get("OTK_TEST_VERSION")) {
  throw new Error("Collection version must match this lane's OTK_TEST_VERSION");
}
const projects = [
  `oc-${version}`,
  `scale-${version}`,
  "themes",
  "visual-canonical",
];
const collection: { id: string; project: string }[] = [];
for (const [index, kind] of ["test", "scale", "themes", "visual"].entries()) {
  const root = join(
    Deno.cwd(),
    ".test-state/runs",
    `collection-${kind}-${crypto.randomUUID()}`,
  );
  await Deno.mkdir(root, { recursive: true });
  const child = await new Deno.Command("npm", {
    args: [
      "--prefix",
      "tests/browser",
      "run",
      kind,
      "--",
      "--list",
      `--project=${projects[index]}`,
    ],
    env: {
      OTK_TEST_COLLECTION: "1",
      OTK_TEST_STANDARD_COLLECTION: kind === "test" ? "1" : "0",
      OTK_TEST_RUN_ROOT: root,
    },
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status;
  if (!child.success) Deno.exit(child.code);
  const report = JSON.parse(
    await Deno.readTextFile(join(root, "outcomes.json")),
  );
  if (
    kind === "visual" && (report.collectionError ||
      report.rows.some((row: { project: string }) =>
        row.project !== "visual-canonical"
      ) ||
      report.rows.map((row: { stableID: string }) => row.stableID).sort().join(
          "\0",
        ) !==
        Object.keys(scenes.frames).sort().join("\0"))
  ) {
    throw new Error(
      "Expected one canonical test for every registered visual frame",
    );
  }
  for (const row of report.rows) {
    if (!qualificationTags(row.tags).length) {
      throw new Error(`No area: ${row.stableID}`);
    }
    collection.push({ id: row.stableID, project: row.project });
  }
}
if (
  (entries as Quarantine[]).some((entry) =>
    entry.project === "visual-canonical"
  )
) {
  throw new Error("Canonical visual tests cannot be quarantined");
}
validateQuarantine(
  (entries as Quarantine[]).filter((entry) => projects.includes(entry.project)),
  collection,
);
console.info(
  "Validated collection and quarantine:",
  collection.length,
  "tests;",
  entries.length,
  "active entries",
);
