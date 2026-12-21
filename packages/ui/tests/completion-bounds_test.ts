// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  commandOptions,
  mentionOptions,
} from "../components/prompt/autocomplete.ts";
import type { CommandOption } from "@otk/protocol";

function numbered(prefix: string, count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `${prefix}${String(index).padStart(2, "0")}`,
  );
}

Deno.test("mention rankings bound each kind independently without reordering matches", () => {
  const files = numbered("hit-a-file-", 51);
  const directories = numbered("hit-b-directory-", 51);
  const agents = numbered("hit-c-agent-", 3);
  const resources = numbered("hit-d-resource-", 51);
  for (const query of ["", "hit"]) {
    const options = mentionOptions({
      files: [
        ...files.map((path) => ({ path, directory: false })),
        ...directories.map((path) => ({ path, directory: true })),
      ],
      agents: agents.map((name) => ({ name })),
      resources: resources.map((name) => ({
        name,
        uri: `file:///${name}`,
        mime: "text/plain",
        server: "fixture",
      })),
      directory: "/project",
      frecency: [],
    }, query);
    assertEquals(options.filter((row) => row.directory).length, 50);
    assertEquals(
      options.filter((row) => row.path && !row.directory).length,
      50,
    );
    assertEquals(options.filter((row) => row.part?.kind === "agent").length, 3);
    assertEquals(
      options.filter((row) => row.id.startsWith("resource:")).length,
      50,
    );
    if (!query) {
      assertEquals(options.map((row) => row.label), [
        ...files.slice(0, 50),
        ...directories.slice(0, 50),
        ...agents,
        ...resources.slice(0, 50),
      ]);
    }
  }
});

Deno.test("slash rankings admit up to 50 commands in empty and fuzzy queries", () => {
  const commands: CommandOption[] = numbered("probe-", 51).map((name) => ({
    name,
    source: "server",
    aliases: [],
  }));
  assertEquals(commandOptions(commands, "").length, 50);
  assertEquals(commandOptions(commands, "probe").length, 50);
});
