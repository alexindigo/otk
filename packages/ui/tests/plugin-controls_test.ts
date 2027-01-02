// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import {
  pluginControlPresentation,
  type SessionPluginControl,
  visiblePluginControls,
} from "../components/plugin-control.ts";
import { toggle } from "../components/selection.ts";
import { composerIconSlotClass } from "../components/prompt/footer/icon-slot.ts";

function control(on = false): SessionPluginControl {
  return {
    source: "builtin",
    pluginId: "example",
    controlId: "watch",
    on,
    revision: 1,
    visible: true,
    status: "ready",
    available: true,
    onChoose() {},
    declaration: {
      id: "watch",
      kind: "toggle",
      slot: "composer.settings",
      after: "owner",
      icon: "baby",
      label: "Babysit session",
      rootOnly: true,
      requiresSettlement: true,
    },
  };
}
Deno.test("plugin control toggle changes immediately while saved state remains honest", () => {
  const value = { ...control(), requested: true };
  const face = pluginControlPresentation(value, String);
  assertEquals(face.selected, true);
  assertEquals(value.on, false);
  assert(face.tooltip.includes("Saving"));
  assertEquals(
    toggle({ on: face.selected })["aria-pressed"],
    "true",
  );
  for (const on of [false, true]) {
    const mark = toggle({ on, class: "otk-icon-button" });
    assertEquals(mark["aria-pressed"], String(on));
    assert(mark.class.includes("otk-icon-button"));
    assert(mark.class.includes("otk-toggle"));
    assertEquals(mark.class.split(" ").includes("is-on"), on);
  }
});
Deno.test("stopped, failed and restarting plugins preserve On and explain unavailable automation", () => {
  for (const status of ["starting", "degraded", "failed", "stopped"] as const) {
    const face = pluginControlPresentation({
      ...control(true),
      status,
      lastPingAt: 123,
    }, String);
    assertEquals(face.selected, true);
    assertEquals(face.degraded, true);
    assert(face.tooltip.includes("saved setting is on"));
    assert(face.tooltip.includes("unavailable"));
    assert(face.tooltip.includes("Last ping"));
  }
});
Deno.test("all three or four visible controls remain directly accessible in catalog order", () => {
  const a = control(),
    b = { ...control(), controlId: "second" },
    c = { ...control(), controlId: "third" };
  assertEquals(visiblePluginControls([]), []);
  assertEquals(visiblePluginControls([a, { ...b, visible: false }, c]), [a, c]);
  assertEquals(visiblePluginControls([a, b, c]), [a, b, c]);
  const d = { ...control(), controlId: "fourth" };
  const all = [a, b, c, d];
  assertEquals(visiblePluginControls(all), all);
  const chosen: boolean[] = [];
  for (
    const item of visiblePluginControls(all.map((item) => ({
      ...item,
      onChoose: (on: boolean) => chosen.push(on),
    })))
  ) item.onChoose(true);
  assertEquals(chosen, [true, true, true, true]);
});
Deno.test("composer binding uses the exact session and shared action, toggle and paint owners", async () => {
  const binding = await Deno.readTextFile(
    new URL("../shell/session-ports.ts", import.meta.url),
  );
  const control = await Deno.readTextFile(
    new URL("../components/PluginControlButton.tsx", import.meta.url),
  );
  const footer = await Deno.readTextFile(
    new URL("../components/prompt/footer/SettingsGroup.tsx", import.meta.url),
  );
  const styles = await Deno.readTextFile(
    new URL("../theme.css", import.meta.url),
  );
  const segment = binding.slice(
    binding.indexOf("pluginControls:"),
    binding.indexOf("sessionID: ()"),
  );
  assert(segment.includes(".controls(target.sessionID)"));
  assert(!segment.includes("rootID"));
  assert(!segment.includes("family("));
  assert(control.includes("<ActionButton"));
  assert(control.includes("toggle({"));
  assert(!control.includes('kind: "pressed"'));
  assert(control.includes("approvalPaint"));
  assert(control.includes("unsettled={paint()}"));
  assert(control.includes('class: "otk-icon-button otk-plugin-control"'));
  assertMatch(control, /return \(\s*<ActionButton/);
  assertMatch(
    control,
    /<Show when=\{pluginIcons\[props\.control\.declaration\.icon\]\}>[\s\S]+?<\/Show>\s*<\/ActionButton>/,
  );
  assertEquals((control.match(/<span\b/g) ?? []).length, 0);
  assert(control.includes('badge={face().degraded ? "!" : undefined}'));
  assert(!control.includes("PluginControlButton.css"));
  assert(!control.includes("<span class={paint()"));
  assert(
    control.includes("when={pluginIcons[props.control.declaration.icon]}"),
  );
  assert(control.includes("icon()()"));
  assert(!control.includes('=== "baby"'));
  assert(!control.includes("<pluginIcons.baby"));
  assertMatch(styles, /\.otk-button-has-badge \{\s*position: relative;\s*\}/);
  assertMatch(styles, /\.otk-button-badge \{[^}]*position: absolute/);
  const ownerIndex = footer.indexOf("<OwnerIndicator");
  const controlIndex = footer.indexOf("<PluginControlButton");
  assert(ownerIndex >= 0);
  assert(controlIndex >= 0);
  assert(controlIndex > ownerIndex);
  assert(
    footer.includes("each={visiblePluginControls(props.pluginControls ?? [])}"),
  );
  assert(!footer.includes("<Menu"));
  assert(!footer.includes("<MoreIcon"));
});

Deno.test("composer owns shared intrinsic-width slots for footer icons and effort", async () => {
  assertEquals(composerIconSlotClass(), "otk-composer-icon-slot");
  assertEquals(composerIconSlotClass("internal"), "otk-composer-icon-slot");
  assertEquals(
    composerIconSlotClass("plugin"),
    "otk-composer-icon-slot otk-composer-plugin-slot",
  );
  const footer = await Deno.readTextFile(
    new URL("../components/prompt/footer/SettingsGroup.tsx", import.meta.url),
  );
  for (const component of ["PermissionsToggle", "OwnerIndicator"]) {
    assertMatch(
      footer,
      new RegExp(
        `<span class=\\{composerIconSlotClass\\(\\)\\}>\\s*<${component}\\b[^]*?\\/>\\s*</span>`,
      ),
    );
  }
  assertMatch(
    footer,
    /<span class=\{composerIconSlotClass\("plugin"\)\}>\s*<PluginControlButton[^]+?\/>\s*<\/span>/,
  );
  assert(!footer.includes("ComposerIconSlot"));
  const styles = await Deno.readTextFile(
    new URL("../components/prompt/footer/SettingsGroup.css", import.meta.url),
  );
  assertMatch(
    styles,
    /\.otk-composer-icon-slot \{[^}]*min-inline-size: var\(--control-size\);[^}]*block-size: var\(--control-size\);[^}]*display: inline-grid;[^}]*place-items: center;/,
  );
  assert(!/(?:^|\s)inline-size:/.test(styles));
  assert(!styles.includes(".otk-composer-icon-slot > .otk-icon-button"));
  assertMatch(
    footer,
    /<PickerSlot kind="effort">\s*<EffortControl \{\.\.\.effort\(\)\} \/>\s*<\/PickerSlot>/,
  );
  const pickers = await Deno.readTextFile(
    new URL("../components/prompt/footer/pickers.tsx", import.meta.url),
  );
  assert(pickers.includes('kind: "mode" | "agent" | "effort"'));
  assert(pickers.includes("`otk-composer-${props.kind}-slot`"));
  const pickerStyles = await Deno.readTextFile(
    new URL("../components/prompt/footer/pickers.css", import.meta.url),
  );
  assertMatch(
    pickerStyles,
    /\.otk-composer-effort-slot \{\s*display: grid;\s*flex: 0 1 auto;\s*min-inline-size: 0;\s*max-inline-size: max-content;\s*\}/,
  );
  assert(
    styles.includes(
      ":has(.otk-composer-plugin-slot ~ .otk-composer-plugin-slot)",
    ),
  );
});

Deno.test("owner indicator sizes normal controls without changing the compact variant", async () => {
  const source = await Deno.readTextFile(
    new URL("../components/OwnerIndicator.tsx", import.meta.url),
  );
  const styles = await Deno.readTextFile(
    new URL("../components/OwnerIndicator.css", import.meta.url),
  );
  assertMatch(
    source,
    /triggerClass=\{props\.small\s*\? "otk-owner-indicator is-small"\s*:\s*"otk-owner-indicator"\}/,
  );
  const compact = styles.match(/\.otk-owner-indicator \{([^}]*)\}/)![1];
  assert(compact.includes("padding: var(--space-1);"));
  assert(!compact.includes("--control-size"));
  assert(!compact.includes("justify-content:"));
  assertMatch(
    styles,
    /\.otk-owner-indicator:not\(\.is-small\) \{\s*justify-content: center;\s*min-inline-size: var\(--control-size\);\s*block-size: var\(--control-size\);\s*padding: 0 var\(--space-1\);\s*\}/,
  );
  assert(!/>\s*svg\b/.test(styles));
  for (const icon of ["ServerIcon", "ContainerIcon"]) {
    assertMatch(
      source,
      new RegExp(
        `<${icon}\\s+size=\\{props\\.small \\? "compact" : "chrome"\\}`,
      ),
    );
  }
});

Deno.test("baby artwork uses the attributed Tabler baby-carriage paths", async () => {
  const icons = await Deno.readTextFile(
    new URL("../components/ChromeIcons.tsx", import.meta.url),
  );
  assert(
    icons.includes(
      "// Tabler Icons, outline/baby-carriage.svg (MIT): https://tabler.io/icons/icon/baby-carriage",
    ),
  );
  const baby = icons.slice(
    icons.indexOf("export function BabyIcon("),
    icons.indexOf("export const pluginIcons"),
  );
  assertEquals(
    [...baby.matchAll(/<path d="([^"]+)" \/>/g)].map((match) => match[1]),
    [
      "M6 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0",
      "M16 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0",
      "M2 5h2.5l1.632 4.897a6 6 0 0 0 5.693 4.103h2.675a5.5 5.5 0 0 0 0 -11h-.5v6",
      "M6 9h14",
      "M9 17l1 -3",
      "M16 14l1 3",
    ],
  );
});
