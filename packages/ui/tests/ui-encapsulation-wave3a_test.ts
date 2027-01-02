// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertStringIncludes,
} from "@std/assert";
import { Source } from "../../../tests/arch/analysis.ts";
import { rules } from "../../../tests/arch/styles.ts";

const read = (file: string) =>
  Deno.readTextFile(new URL(`../${file}`, import.meta.url));

Deno.test("W3A: CheckboxMarkIcon owns checked paint and preserves its dot contract", async () => {
  const icons = await read("components/ChromeIcons.tsx");
  const checkbox = icons.slice(
    icons.indexOf("export const CheckboxMarkIcon"),
    icons.indexOf("export const TaskStatusIcon"),
  );
  assertMatch(
    checkbox,
    /<rect[\s\S]*?fill=\{props.checked \? "currentColor" : "none"\}/,
  );
  assertMatch(
    checkbox,
    /<Show when=\{props.checked\}>[\s\S]*?<circle[\s\S]*?class="otk-checkbox-dot"[\s\S]*?fill="var\(--otk-cta-label\)"[\s\S]*?stroke="none"/,
  );
  for (
    const [file, slot] of [
      ["Checkbox", "otk-checkbox-mark-slot"],
      ["ChoiceFrame", "otk-choice-mark-slot"],
    ]
  ) {
    const css = await read(`components/${file}.css`);
    assertNotMatch(css, />\s*rect|\.otk-checkbox-dot/);
    assert(
      rules(css).some((rule) =>
        rule.selector.endsWith(`.${slot}`) &&
        rule.declarations.get("color") === "var(--otk-accent)"
      ),
    );
  }
});

Deno.test("W3A: ProjectTabs owns both paging cells around shared EdgeTriangle faces", async () => {
  const tabs = new Source(await read("components/ProjectTabs.tsx"));
  const controls = tabs.all.filter((node) =>
    node.type === "JSXElement" &&
    tabs.name(node.openingElement.name) === "EdgeTriangle"
  );
  assertEquals(controls.length, 2);
  for (const control of controls) {
    const slot = tabs.parent.get(control);
    assert(slot?.type === "JSXElement");
    assertEquals(tabs.name(slot.openingElement.name), "span");
    assertEquals(
      tabs.string(tabs.attr(slot.openingElement, "class")),
      "otk-edge-slot",
    );
  }
  const slot = rules(await read("components/ProjectTabs.css"))
    .find((rule) => rule.selector === ".otk-edge-slot")?.declarations;
  for (
    const [key, value] of [
      ["flex", "none"],
      ["display", "grid"],
      ["place-items", "center"],
      ["inline-size", "var(--control-size)"],
      ["block-size", "var(--control-size)"],
    ]
  ) assertEquals(slot?.get(key), value);
  const edge = await read("components/EdgeTriangle.tsx");
  assertStringIncludes(edge, "<Show when={props.visible}>");
  assertStringIncludes(edge, "<ButtonFace");
  assertStringIncludes(edge, "<Icon>");
  assertStringIncludes(edge, 'class="otk-icon-button otk-edge-triangle"');
  assertNotMatch(edge, /<svg|<button|otk-edge-slot/);
  assertNotMatch(
    await read("components/EdgeTriangle.css"),
    /otk-edge-slot|\.otk-edge-triangle\s+svg/,
  );
  assertNotMatch(
    await Deno.readTextFile(
      new URL("../../../tests/arch/text-layout.ts", import.meta.url),
    ),
    /EdgeTriangle\.css/,
  );
});

Deno.test("W3A: InlineTakeovers owns spacing around each contribution", async () => {
  const source = await read("components/ComposerTakeovers.tsx");
  assertMatch(
    source,
    /<div class="otk-inline-takeover-slot">\s*\{item\(\)\.component\(\{/,
  );
  assertStringIncludes(
    source,
    "opened: (home) => keyboard?.focusOwner.takeoverOpened(home)",
  );
  const slot = rules(await read("components/ComposerTakeovers.css"))
    .find((rule) => rule.selector === ".otk-inline-takeover-slot");
  assertEquals(
    slot?.declarations.get("margin-block-end"),
    "var(--message-gap,var(--space-6))",
  );
  const question = rules(await read("components/QuestionDock.css"))
    .filter((rule) => rule.selector === ".otk-question-dock");
  assert(
    question.every((rule) =>
      [...rule.declarations.keys()].every((key) => !key.startsWith("margin"))
    ),
  );
});

Deno.test("W3A: SessionView owns dock framing while Terminal keeps its ARIA mount", async () => {
  const session = await read("components/SessionView.tsx");
  assertMatch(
    session,
    /<div\s+class="otk-session-dock-item otk-composer-surface"\s+hidden=\{!props.dockHost \|\|\s*!dock\(\)\.visible\(sessionPorts, props.dockHost\)\}\s*>\s*\{dock\(\)\.component\(\)\}/,
  );
  const css = await read("components/SessionView.css");
  assertNotMatch(css, /\.otk-composer-surface/);
  const slot = rules(css)
    .find((rule) => rule.selector === ".otk-session-dock-item:not([hidden])")
    ?.declarations;
  for (
    const [key, value] of [
      ["display", "flex"],
      ["inline-size", "100%"],
      ["max-inline-size", "var(--lane-width)"],
      ["min-block-size", "0"],
      ["margin-inline", "auto"],
    ]
  ) assertEquals(slot?.get(key), value);
  const terminal = await read("features/terminal/Terminal.tsx");
  assertNotMatch(terminal, /otk-composer-surface/);
  assertMatch(
    terminal,
    /id=\{terminalDockID\(target.sessionID\)\}\s+class="otk-terminal-dock-host"\s+hidden=\{target.box.mode !== "docked"\}/,
  );
  const source = new Source(terminal);
  const host = source.all.find((node) =>
    node.type === "JSXElement" &&
    source.string(source.attr(node.openingElement, "class")) ===
      "otk-terminal-dock-host"
  );
  assert(host);
  assertEquals(source.parent.get(host)?.type, "JSXFragment");
  const terminalCss = rules(await read("features/terminal/terminal.css"));
  const hostCss = terminalCss.find((rule) =>
    rule.selector.includes(".otk-terminal-dock-host:not([hidden])")
  )?.declarations;
  assertEquals(hostCss?.get("display"), "flex");
  assertEquals(hostCss?.get("flex"), "1");
});

Deno.test("W3A: SessionView owns notification containment and overlay occupancy", async () => {
  const session = await read("components/SessionView.tsx");
  assertMatch(
    session,
    /class=\{\[\s*"otk-transcript-notifications",\s*POPOVER_BLOCK_CLEARANCE,?\s*\]\}\s*>\s*\{props.transcriptOverlay\}/,
  );
  const css = rules(await read("components/SessionView.css"));
  const notifications = css
    .find((rule) => rule.selector === ".otk-transcript-notifications")
    ?.declarations;
  assertEquals(notifications?.get("display"), "grid");
  assertEquals(notifications?.get("contain"), "size");
  assertEquals(
    notifications?.get("grid-template"),
    "minmax(0,1fr)/minmax(0,1fr)",
  );
  for (
    const selector of [
      ".otk-transcript-notifications>div",
      ".otk-transcript-notifications>div>div",
    ]
  ) {
    assertEquals(
      css.find((rule) => rule.selector === selector)?.declarations.get(
        "display",
      ),
      "contents",
    );
  }
  for (
    const selector of [
      ".otk-session-view:has([data-popover-placement=bounds-end]:popover-open) .otk-transcript-notifications",
      ".otk-transcript-stage[data-inline-confirmation]>.otk-transcript-notifications",
    ]
  ) {
    const occupancy = css.find((rule) =>
      rule.selector.replaceAll('"', "") === selector
    )?.declarations;
    assertEquals(occupancy?.get("contain"), "inline-size");
    assertEquals(occupancy?.get("min-block-size"), "0");
  }
  assertNotMatch(
    await read("shell/Shell.css"),
    /otk-session-view|otk-transcript-stage|otk-transcript-notifications/,
  );
  const shell = await read("shell/Shell.tsx");
  assertNotMatch(shell, /otk-transcript-notifications|POPOVER_BLOCK_CLEARANCE/);
  assertStringIncludes(shell, "onSettled(() => props.mount(element))");
  assertStringIncludes(shell, "return <div ref={element} />;");
  assertStringIncludes(shell, "<TranscriptToastSlot");
});
