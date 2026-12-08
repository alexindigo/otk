// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";

function capacityOwnerViolations(source: string, path: string): number[] {
  if (path === "core/requests/admission.ts") return [];
  return source.split("\n").flatMap((line, offset) =>
    /(["'`])request\.capacity\1/.test(line) ? [offset + 1] : []
  );
}

Deno.test("server load refusal can only originate from the typed background admission owner", () => {
  const root = fromFileUrl(new URL("../../", import.meta.url));
  const directories = ["core/"];
  const errors: string[] = [];
  for (const directory of directories) {
    for (const entry of Deno.readDirSync(join(root, directory))) {
      const file = directory + entry.name;
      if (entry.isDirectory) directories.push(file + "/");
      else if (entry.isFile && /\.ts$/.test(file) && !/_test\.ts$/.test(file)) {
        const source = Deno.readTextFileSync(join(root, file));
        for (const line of capacityOwnerViolations(source, file)) {
          errors.push(`${file}:${line}`);
        }
      }
    }
  }
  assertEquals(errors, []);
});

Deno.test("the capacity audit rejects bypasses but allows actionable payload validation", () => {
  assertEquals(
    capacityOwnerViolations(
      `reject({ code: "request.capacity" })`,
      "core/features/questions.ts",
    ),
    [1],
  );
  assertEquals(
    capacityOwnerViolations(
      `reject({ code: "request.payload-too-large" })`,
      "core/ws/connections.ts",
    ),
    [],
  );
});
