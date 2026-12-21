// SPDX-License-Identifier: LGPL-3.0-only
import type { CatalogFile, CommandOption } from "@otk/protocol";
import { join } from "@std/path";

export const visualCompletionCommands: CommandOption[] = [
  {
    name: "check-release",
    description: "Check the release bundle",
    aliases: [],
    source: "server",
  },
  {
    name: "export-notes",
    description: "Export the release notes",
    aliases: [],
    source: "server",
  },
];

export function visualCompletionFiles(directory: string): CatalogFile[] {
  return [
    { path: "README.md", directory: false },
    { path: "src", directory: true },
    ...Array.from({ length: 320 }, (_, index) => ({
      path: `src/check-${String(index + 1).padStart(3, "0")}.ts`,
      directory: false,
    })),
  ].map((file) => ({ ...file, canonicalPath: join(directory, file.path) }));
}
