// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  inlinePluginControls,
  pluginControlPresentation,
  type SessionPluginControl,
} from "../components/plugin-control.ts";
import { toggle } from "../components/selection.ts";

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
Deno.test("failed and restarting plugins preserve On and explain unavailable automation", () => {
  for (const status of ["starting", "degraded", "failed"] as const) {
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
Deno.test("inline controls cap deterministic catalog order to two visible icons", () => {
  const a = control(),
    b = { ...control(), controlId: "second" },
    c = { ...control(), controlId: "third" };
  assertEquals(inlinePluginControls([a, { ...b, visible: false }, c]), [a, c]);
  assertEquals(inlinePluginControls([a, b, c]), [a, b]);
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
    new URL("../components/PluginControlButton.css", import.meta.url),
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
  assert(!styles.includes("is-selected"));
  assert(
    footer.indexOf("<PluginControlButton") > footer.indexOf("<OwnerIndicator"),
  );
});
