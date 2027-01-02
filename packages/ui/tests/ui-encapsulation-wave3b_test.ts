// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertStringIncludes,
} from "@std/assert";

const read = (file: string) =>
  Deno.readTextFile(new URL(`../components/${file}`, import.meta.url));

Deno.test("W3B: MessageActions owns compact density behind its public input", async () => {
  const actions = await read("MessageActions.tsx");
  assertMatch(actions, /density\?: "default" \| "compact"/);
  assertStringIncludes(actions, "data-density={props.density}");
  assertMatch(
    await read("MessageActions.css"),
    /\.otk-message-action-group\[data-density="compact"\]\s*\{\s*--control-size: calc\(24 \* var\(--otk-unit\)\);\s*--message-action-gap: calc\(2 \* var\(--otk-unit\)\);\s*\}/,
  );
  assertMatch(
    await read("CodeBlock.tsx"),
    /<MessageActions\b[^>]*density="compact"/,
  );
  assertNotMatch(
    await read("CodeBlock.css"),
    /--(?:control-size|message-action-gap)\s*:/,
  );
});

Deno.test("W3B: TurnUsage owns a centered shared-control hit target", async () => {
  const trigger = (await read("TurnUsage.css")).match(
    /\.otk-turn-usage-trigger\s*\{([^}]+)\}/,
  )?.[1] ?? "";
  assertMatch(trigger, /display:\s*inline-flex\s*;/);
  assertMatch(trigger, /align-items:\s*center\s*;/);
  assertMatch(trigger, /min-block-size:\s*var\(--control-size\)\s*;/);
});

Deno.test("W3B: FittedActions gives measured and live pills the same owned face", async () => {
  const fitted = await read("FittedActions.tsx");
  assertMatch(
    fitted,
    /const pillClass = \(icon\?: \(\) => Element\) =>\s*icon \? "otk-icon-button" : "otk-pill otk-fitted-action-pill"/,
  );
  assertEquals(fitted.match(/pillClass\(item\(\)\.icon\)/g)?.length, 2);
  const css = await read("FittedActions.css");
  assertMatch(css, /\.otk-fitted-action-pill\s*\{\s*font-weight:\s*500;\s*\}/);
  assertNotMatch(css, /\.otk-overflow-(?:measure|item)\b/);
});

Deno.test("W3B: full metadata centers its content without overriding compact hiding", async () => {
  const css = await read("ChromeMeta.css");
  const selector = ".otk-meta-item > .otk-meta-full";
  const hidden =
    ".otk-meta-item.is-compact:not([data-meta-compact]) > .otk-meta-full";
  const full = css.match(/\.otk-meta-item > \.otk-meta-full\s*\{([^}]+)\}/)
    ?.[1] ?? "";
  assertMatch(full, /display:\s*inline-flex\s*;/);
  assertMatch(full, /align-items:\s*center\s*;/);
  assertMatch(full, /min-inline-size:\s*0\s*;/);
  assertEquals(css.indexOf(selector) < css.indexOf(hidden), true);
  assertMatch(
    css,
    /\.otk-meta-item\.is-compact:not\(\[data-meta-compact\]\) > \.otk-meta-full\s*\{\s*display:\s*none\s*;\s*\}/,
  );
});

Deno.test("W3B: zoom and previous artwork use the shared chrome icon contract", async () => {
  const icons = await read("ChromeIcons.tsx");
  for (const name of ["ZoomOutIcon", "ZoomInIcon", "ChevronLeftIcon"]) {
    assertMatch(
      icons,
      new RegExp(
        `export const ${name} = \\(props: IconProps = \\{\\}\\) => \\(\\s*<Icon size=\\{props.size\\} class=\\{props.class\\}>`,
      ),
    );
  }
  assertStringIncludes(icons, '<circle cx="10" cy="10" r="7" />');
  assertStringIncludes(icons, '<path d="M7 10h6M21 21l-6-6" />');
  assertStringIncludes(icons, '<path d="M7 10h6M10 7v6M21 21l-6-6" />');
  assertStringIncludes(icons, '<path d="M15 6l-6 6l6 6" />');
});

Deno.test("W3B: image viewers compose shared icons without local SVG or sizing", async () => {
  const image = await read("ImageView.tsx");
  const file = await read("parts/FilePart.tsx");
  assertMatch(
    image,
    /import \{ ZoomInIcon, ZoomOutIcon \} from "\.\/ChromeIcons\.tsx"/,
  );
  assertMatch(
    file,
    /import \{ ChevronIcon, ChevronLeftIcon \} from "\.\.\/ChromeIcons\.tsx"/,
  );
  for (const name of ["ZoomOutIcon", "ZoomInIcon"]) {
    assertStringIncludes(image, `<${name} />`);
  }
  for (const name of ["ChevronLeftIcon", "ChevronIcon"]) {
    assertStringIncludes(file, `<${name} />`);
  }
  assertNotMatch(image, /<svg\b/);
  assertNotMatch(file, /<svg\b/);
  for (const path of ["ImageView.css", "parts/FilePart.css"]) {
    assertNotMatch(await read(path), /[^{}]*\bsvg\b[^{}]*\{/);
  }
});
