// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { toggle } from "../components/selection.ts";

Deno.test("binary on state binds pressed semantics without selection marks", () => {
  for (const on of [false, true]) {
    const state = toggle({ on, class: "control" });
    assertEquals(state["aria-pressed"], String(on));
    assertEquals(state.class, `control otk-toggle${on ? " is-on" : ""}`);
    assert(!/selection|selected/.test(JSON.stringify(state)));
  }
});

Deno.test("toggle consumers cannot acquire selection marks; shared checkboxes and disclosures stay distinct from panel choices", async () => {
  const read = (path: string) =>
    Deno.readTextFile(new URL(`../${path}`, import.meta.url));
  const auto = await read("features/prompt/approvals.tsx");
  const trigger = auto.match(/<Menu\b[\s\S]*?tooltip=/)?.[0];
  assert(trigger);
  assert(trigger.includes("triggerOn={on()}"));
  assert(!/selection\(|SelectionContent|data-otk-selection/.test(trigger));
  const disclosure = await read("components/Disclosure.tsx");
  assert(/\.\.\.toggle\(\{\s*on: props\.popup\?\.on/.test(disclosure));
  assertEquals(toggle({ class: "disclosure" }), { class: "disclosure" });
  const controls = await read("components/PreferenceControls.tsx");
  const binary = controls.match(
    /<label\s+class=\{\["otk-preference-toggle",[^\]]+\]\}[\s\S]*?<\/label>/,
  )?.[0];
  assert(binary);
  assert(binary.includes("<Checkbox"));
  const checkbox = await read("components/Checkbox.tsx");
  assert(checkbox.includes('type="checkbox"'));
  assert(checkbox.includes("<CheckboxMarkIcon"));
  assert(!/selection\(|data-otk-selection/.test(checkbox));
  const checkboxCss = await read("components/Checkbox.css");
  assert(checkboxCss.includes("var(--otk-accent)"));
  assert(!checkboxCss.includes(".otk-checkbox-dot"));
  const icons = await read("components/ChromeIcons.tsx");
  const mark = icons.slice(
    icons.indexOf("export const CheckboxMarkIcon"),
    icons.indexOf("export const TaskStatusIcon"),
  );
  assert(mark.includes('fill={props.checked ? "currentColor" : "none"}'));
  assert(
    /<circle[\s\S]*?class="otk-checkbox-dot"[\s\S]*?fill="var\(--otk-cta-label\)"/
      .test(mark),
  );
  assert(!/selection\(|data-otk-selection/.test(binary));
  assert(controls.includes('control().kind === "segmented"'));
  assert(controls.includes("<ExclusiveSegment"));
  assert(
    controls.includes(
      'data-otk-selection={props.vertical ? "vertical" : "horizontal"}',
    ),
  );
  const shell = await read("shell/Shell.tsx");
  for (const match of shell.matchAll(/<button\b[\s\S]*?<\/button>/g)) {
    if (!match[0].includes("aria-expanded=")) continue;
    assert(!/selection\(|data-otk-selection/.test(match[0]));
  }
  const panel = await read("components/RightPanel.tsx");
  assert(panel.includes('kind: "selected"'));
  assert(panel.includes("...selection({"));
  assert(panel.includes("data-otk-selection="));
});
