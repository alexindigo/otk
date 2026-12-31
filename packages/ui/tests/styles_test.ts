// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";

Deno.test("component-owned CSS is imported by its owner and retains structural terminal geometry", async () => {
  const base = new URL("../", import.meta.url);
  let owned = 0;
  async function inspect(directory: URL): Promise<void> {
    for await (const entry of Deno.readDir(directory)) {
      const file = new URL(
        entry.name + (entry.isDirectory ? "/" : ""),
        directory,
      );
      if (entry.isDirectory) {
        await inspect(file);
        continue;
      }
      if (!entry.name.endsWith(".css")) continue;
      const owner = new URL(entry.name.replace(/\.css$/, ".tsx"), directory);
      const source = await Deno.readTextFile(owner);
      assert(
        source.includes(`import "./${entry.name}" with { type: "text" };`),
        `${entry.name} must be imported by its component`,
      );
      const css = await Deno.readTextFile(file);
      assert(
        !/\b(?:top|left|right|bottom)\s*:\s*calc\(/.test(css),
        `${entry.name} must not introduce arithmetic alignment`,
      );
      owned++;
    }
  }
  await inspect(new URL("components/", base));
  assert(owned > 0, "No component-owned styles were inspected");
  const message = await Deno.readTextFile(
    new URL("components/MessageFooter.css", base),
  );
  assert(
    message.includes(".otk-message-footer") &&
      message.includes("align-items: center"),
  );
  const code = await Deno.readTextFile(new URL("components/Code.css", base));
  assert(code.includes("grid-template-columns: auto minmax(0, 1fr)"));
  const theme = await Deno.readTextFile(new URL("theme.css", base));
  for (
    const token of [
      "--bg: var(--otk-bg)",
      "--fg: var(--otk-fg)",
      "--accent: var(--otk-action-text)",
      "--otk-action-text: var(--otk-accent-text)",
      '"IBM Plex Sans"',
      "font-family: var(--font-ui)",
      '"IBM Plex Mono"',
    ]
  ) assert(theme.includes(token));
  // Branding values belong to the palette owner.
  const dark = JSON.parse(
    await Deno.readTextFile(new URL("features/theme/otk-dark.json", base)),
  );
  for (
    const [slot, value] of Object.entries({
      bg: "#1a1c1e",
      fg: "#e6eaef",
      accent: "#ff4d00",
    })
  ) {
    assert(dark.colors[slot] === value);
  }
});

Deno.test("shared font stacks preserve Latin fonts before bundled JP and system CJK fallbacks", async () => {
  const theme = await Deno.readTextFile(
    new URL("../theme.css", import.meta.url),
  );
  for (
    const [token, stack] of [
      [
        "--font-ui",
        '"IBM Plex Sans", "IBM Plex Sans JP", "Noto Sans CJK JP", "Noto Sans CJK SC", "Noto Sans CJK KR", "Hiragino Sans", sans-serif',
      ],
      [
        "--font-mono",
        '"IBM Plex Mono", "IBM Plex Sans JP", "Noto Sans Mono CJK JP", "Noto Sans CJK JP", "Noto Sans CJK SC", "Noto Sans CJK KR", "Hiragino Sans", monospace',
      ],
    ]
  ) {
    assertEquals(
      theme.match(new RegExp(`${token}:\\s*([^;]+);`))?.[1].replace(
        /\s+/g,
        " ",
      ),
      stack,
      token,
    );
  }
});
