// SPDX-License-Identifier: LGPL-3.0-only
import { sourceInventory } from "./analysis.ts";

Deno.test("report production modules over the review size budget", async () => {
  const budget = 1200;
  const sources = await sourceInventory({
    include: (path) => /\.[cm]?[jt]sx?$/.test(path),
  });
  const oversized = [...sources].flatMap(([path, text]) => {
    const lines = text.trimEnd().split("\n").length;
    return lines > budget ? [{ path, lines }] : [];
  }).sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
  if (!oversized.length) return;
  console.log(
    `Module size (report only, budget ${budget} lines):\n${
      oversized.map(({ path, lines }) => `  ${lines} ${path}`).join("\n")
    }`,
  );
});
