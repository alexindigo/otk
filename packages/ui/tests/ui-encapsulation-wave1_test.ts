// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch, assertRejects } from "@std/assert";
import { iconClass } from "../components/icon-size.ts";
import { primaryActionBusy } from "../components/primary-action-busy.ts";

const read = (path: string) =>
  Deno.readTextFile(new URL(`../${path}`, import.meta.url));

Deno.test("W1: settings review paint cannot size sidebar availability facts", async () => {
  for (
    const path of [
      "features/project-settings.tsx",
      "features/project-settings.css",
    ]
  ) {
    const source = await read(path);
    assert(!source.includes("otk-project-availability"));
    assert(source.includes("otk-project-settings-review"));
  }
  assert(
    (await read("components/ProjectInbox.tsx")).includes(
      "otk-project-availability",
    ),
  );
});

Deno.test("W2: icon artwork defaults to chrome and supports compact and inherited sizes", () => {
  assertEquals(iconClass(), "otk-chrome-icon");
  assertEquals(iconClass("compact"), "otk-compact-icon");
  assertEquals(iconClass("inherit"), undefined);
  assertEquals(iconClass("inherit", "custom"), "custom");
  assertEquals(
    iconClass("chrome", "custom otk-chrome-icon custom"),
    "otk-chrome-icon custom",
  );
  assertEquals(
    iconClass("compact", " custom  otk-compact-icon "),
    "otk-compact-icon custom",
  );
});

Deno.test("W2: every exported chrome and tool icon forwards the shared size and class inputs", async () => {
  const icon = await read("components/Icon.tsx");
  assert(
    icon.includes('export type IconSize = "chrome" | "compact" | "inherit"'),
  );
  assert(
    icon.includes(
      "export type IconProps = { class?: string; size?: IconSize }",
    ),
  );
  assert(icon.includes("iconClass(props.size, props.class)"));
  for (
    const path of [
      "components/ChromeIcons.tsx",
      "components/tools/ToolIcons.tsx",
    ]
  ) {
    const source = await read(path);
    const exports = source.split(/(?=export (?:const|function) \w+Icon\b)/)
      .slice(1);
    assert(exports.length >= 3);
    for (const declaration of exports) {
      const body = declaration.replace(/^export /, "").split(
        /export (?:const|function) /,
      )[0];
      assert(body.includes("IconProps"), body.split("\n")[0]);
      assert(body.includes("size={props.size}"), body.split("\n")[0]);
      assert(body.includes("props.class"), body.split("\n")[0]);
    }
  }
  const actions = await read("components/MessageActions.tsx");
  assert(actions.includes("<RunIcon />"));
  assert(!(await read("components/MessageActions.css")).includes("svg"));
  assertMatch(
    await read("components/ChromeIcons.tsx"),
    /<SvgIcon\s+size=\{props\.size\}\s+class=\{props\.class\}/,
  );
});

Deno.test("W2: project menu artwork uses chrome defaults and tool rows retain compact sizes", async () => {
  const chip = await read("components/ProjectChip.tsx");
  assertEquals((chip.match(/<Icon(?:\s|>)/g) ?? []).length, 4);
  assertEquals(
    (chip.match(/<Icon(?: class=\{props\.class\})?>/g) ?? []).length,
    4,
  );
  assert(
    (await read("components/parts/RecordRow.tsx")).includes(
      '<Icon size="compact">',
    ),
  );
  assert(
    (await read("features/terminal/Terminal.tsx")).includes(
      '<RunIcon size="compact" />',
    ),
  );
  assert(
    !(await read("features/terminal/terminal.css")).includes(
      "otk-terminal-run-icon",
    ),
  );
  assertMatch(
    await read("components/tools/ToolFrame.css"),
    /\.otk-tool-icon svg \{\s*width: var\(--icon-compact\);\s*height: var\(--icon-compact\);/,
  );
  assertMatch(
    await read("theme.css"),
    /\.otk-compact-icon \{\s*width: var\(--icon-compact\);\s*height: var\(--icon-compact\);\s*flex: none;/,
  );
});

Deno.test("W3: the button face owns badges and unsettled paint without feature wrappers", async () => {
  const face = await read("components/ButtonFace.tsx");
  assert(face.includes("unsettled?: UnsettledPaint"));
  assert(face.includes("badge?: Element"));
  assert(face.includes("const paint = () => unsettled(props.unsettled)"));
  assert(face.includes("buttonFaceStyle(props.style, paint()?.style)"));
  assert(
    face.includes('aria-busy={props["aria-busy"] ?? paint()?.["aria-busy"]}'),
  );
  assert(face.includes('class="otk-button-badge" aria-hidden="true"'));
  const plugin = await read("components/PluginControlButton.tsx");
  assertEquals((plugin.match(/<span\b/g) ?? []).length, 0);
  assert(plugin.includes('badge={face().degraded ? "!" : undefined}'));
  await assertRejects(
    () => read("components/PluginControlButton.css"),
    Deno.errors.NotFound,
  );
  const primary = await read("components/PrimaryAction.tsx");
  assert(primary.includes("unsettled?: UnsettledPaint"));
  assert(primary.includes("unsettled={props.unsettled}"));
  assert(
    primary.includes(
      "aria-busy={primaryActionBusy(props.state, props.unsettled)}",
    ),
  );
});

Deno.test("W3: primary busy state includes unsettled paint without confusing ARIA strings with booleans", () => {
  const paint = { settled: "var(--fg)", requested: "var(--otk-action-text)" };
  const settled = { pending: false, progress: "Saving viewed conversation" };
  assertEquals(primaryActionBusy(settled, paint), "true");
  assertEquals(primaryActionBusy(settled, undefined), "false");
  assertEquals(primaryActionBusy({ pending: true }, paint), "true");
  assertEquals(primaryActionBusy({ pending: true }, undefined), "true");
});

Deno.test("W3: picker adapters carry unsettled state to the actual interactive or static face", async () => {
  const picker = await read("components/ListPicker.tsx");
  assert(picker.includes("triggerUnsettled?: UnsettledPaint"));
  assert(picker.includes("triggerUnsettled={props.triggerUnsettled}"));
  const select = await read("components/Select.tsx");
  assert(
    select.includes('<span class={["otk-select", props.containerClass]}>'),
  );
  assert(!select.includes("unsettled(choicePaint"));
  assert(select.includes("triggerUnsettled={choicePaint(!!props.unsettled)}"));
  assert(select.includes("unsettled={choicePaint(!!props.unsettled)}"));
  const trigger = await read("components/PickerTrigger.tsx");
  assert(trigger.includes('unsettled(props.unsettled, "otk-select-value")'));
  assert(trigger.includes("class={paint()?.class}"));
  assert(trigger.includes("style={paint()?.style}"));
  assert(trigger.includes('aria-busy={paint()?.["aria-busy"]}'));
  assert(!trigger.includes("{...unsettled("));
});

Deno.test("W4: slot feedback stays in one persistent cell and compact reasons stay accessible", async () => {
  const action = await read("components/ActionButton.tsx");
  assert(action.includes('status?: "owner-tooltip" | "slot"'));
  assert(action.includes("<ActionSlot"));
  assert(action.includes("pending={slotPending()}"));
  assert(action.includes('descriptionMode() === "sr-only" ? "otk-sr-only"'));
  assert(action.includes('ownerStatus() || props.status === "slot"'));
  const subagents = await read("components/Subagents.tsx");
  assertMatch(subagents, /pendingLabel="Clearing\.\.\."\s+status="slot"/);
  const terminal = await read("features/terminal/Terminal.tsx");
  for (const name of ["add", "createContainer"]) {
    assertMatch(
      terminal,
      new RegExp(
        `<ActionButton\\s+action=\\{${name}\\}\\s+status="owner-tooltip"[^>]+onFeedback=\\{\\(outcome\\) =>\\s+model\\.failure\\(new FeedbackFailure\\(outcome\\.feedback\\)\\)\\}`,
      ),
    );
  }
  const attach = await read("components/prompt/footer/AttachControl.tsx");
  assert(attach.includes('<span id={description} class="otk-sr-only">'));
  assert(
    attach.includes("[props.hint, props.disabledReason].filter(Boolean).join("),
  );
  assert(!attach.includes("ChromeMeta"));
  assert(
    attach.includes(
      'aria-disabled={props.disabledReason ? "true" : undefined}',
    ),
  );
  assert(!/\sdisabled\s*=/.test(attach));
  assert(
    attach.includes(
      "aria-describedby={props.disabledReason ? description : undefined}",
    ),
  );
  assert(attach.includes("if (!props.disabledReason) fileInput?.click()"));
  assertMatch(
    await read("theme.css"),
    /\.otk-sr-only \{[^}]*position: absolute;[^}]*clip-path: inset\(50%\);[^}]*overflow: hidden;/,
  );
});

Deno.test("W4: shared disabled paint and press behavior cover every aria-disabled button", async () => {
  const theme = await read("theme.css");
  assertMatch(
    theme,
    /button:disabled,\s*button\[aria-disabled="?true"?\] \{\s*opacity: \.5;\s*cursor: default;/,
  );
  assertMatch(
    theme,
    /button:where\(:not\(\.otk-cta-label, \.otk-confirm-danger\)\):active:not\(:disabled, \[aria-disabled="?true"?\]\)/,
  );
});
