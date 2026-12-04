// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { property, type t } from "./syntax.ts";

const attachPath = "packages/ui/components/prompt/footer/AttachControl.tsx";

/** D97/D98: this one DOM gesture must activate its file input synchronously. */
function localAttachGesture(source: Source, button: t.JSXOpeningElement) {
  const element = source.parent.get(button);
  const mount = element && source.parent.get(element);
  const owner = mount && source.function(mount);
  const open = source.value(source.attr(button, "onClick"));
  if (
    source.path !== attachPath || property(button.name) !== "button" ||
    source.string(source.attr(button, "type")) !== "button" ||
    mount?.type !== "JSXFragment" || owner?.type !== "FunctionDeclaration" ||
    owner.id?.name !== "AttachControl" ||
    open?.type !== "ArrowFunctionExpression" ||
    source.scope(open) !== owner.body || open.async ||
    open.body.type !== "BlockStatement" || open.body.body.length !== 2
  ) return false;
  const [stop, guard] = open.body.body;
  const event = open.params[0];
  const props = owner.params[0];
  const memberOf = (node: t.Node, object: t.Node | undefined, key: string) =>
    (node.type === "MemberExpression" ||
      node.type === "OptionalMemberExpression") &&
    !node.computed && property(node.property) === key &&
    node.object.type === "Identifier" && object?.type === "Identifier" &&
    source.binding(node.object.name, node.object)?.declaration === object;
  const handlers = button.attributes.filter((attr) =>
    attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" &&
    /^on/i.test(attr.name.name)
  );
  if (
    handlers.length !== 1 || button.attributes.some((attr) => {
      if (attr.type === "JSXAttribute") {
        return attr.name.type === "JSXNamespacedName";
      }
      const value = source.value(attr.argument);
      const origin = value?.type === "CallExpression" &&
        source.imported(value.callee);
      return !origin || origin.module !== "../../tooltip.ts" ||
        origin.name !== "tooltip";
    })
  ) return false;
  if (
    stop.type !== "ExpressionStatement" ||
    stop.expression.type !== "OptionalCallExpression" ||
    stop.expression.arguments.length ||
    !memberOf(stop.expression.callee, event, "stopPropagation") ||
    guard.type !== "IfStatement" || guard.alternate ||
    guard.test.type !== "UnaryExpression" || guard.test.operator !== "!" ||
    !memberOf(guard.test.argument, props, "disabledReason") ||
    guard.consequent.type !== "ExpressionStatement"
  ) return false;
  const click = guard.consequent.expression;
  if (
    click.type !== "OptionalCallExpression" || click.arguments.length ||
    click.callee.type !== "OptionalMemberExpression" || click.callee.computed ||
    property(click.callee.property) !== "click" ||
    click.callee.object.type !== "Identifier"
  ) return false;
  const ref = source.binding(click.callee.object.name, click.callee.object);
  if (ref?.scope !== owner.body || !ref.mutable || ref.value || ref.written) {
    return false;
  }
  const ownsInput = mount.children.some((child) => {
    if (child.type !== "JSXElement") return false;
    const input = child.openingElement;
    const inputRef = source.value(source.attr(input, "ref"));
    return property(input.name) === "input" &&
      source.string(source.attr(input, "type")) === "file" &&
      input.attributes.every((attr) => attr.type === "JSXAttribute") &&
      ["hidden", "multiple"].every((key) =>
        input.attributes.some((attr) =>
          attr.type === "JSXAttribute" && property(attr.name) === key &&
          attr.value === null
        )
      ) && inputRef?.type === "Identifier" &&
      source.binding(inputRef.name, inputRef) === ref;
  });
  return ownsInput && owner.body.body.some((statement) => {
    if (statement.type !== "ExpressionStatement") return false;
    const settled = statement.expression;
    if (settled.type !== "CallExpression") return false;
    const origin = source.imported(settled.callee);
    const [register] = settled.arguments;
    return origin?.module === "solid-js" && origin.name === "onSettled" &&
      register?.type === "ArrowFunctionExpression" && !register.async &&
      register.body.type === "CallExpression" &&
      memberOf(register.body.callee, props, "registerOpener") &&
      register.body.arguments.length === 1 &&
      source.value(register.body.arguments[0]) === open;
  });
}

/** Native activation belongs to ActionButton; legacy sites are frozen below. */
export function actionControls(path: string, text: string): number[] {
  const source = new Source(text, path);
  const yields = (
    node: t.Node | undefined | null,
    names: readonly string[],
    seen = new Set<t.Node>(),
  ): boolean => {
    const value = source.value(node);
    if (!value || seen.has(value)) return false;
    seen.add(value);
    if (names.includes(source.string(value) ?? "")) return true;
    const child = (node: t.Node | undefined | null) =>
      yields(node, names, new Set(seen));
    switch (value.type) {
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return child(value.body);
      case "BlockStatement":
        return value.body.some(child);
      case "ReturnStatement":
        return child(value.argument);
      case "IfStatement":
      case "ConditionalExpression":
        return child(value.consequent) || child(value.alternate);
      case "LogicalExpression":
        return child(value.left) || child(value.right);
      case "SequenceExpression":
        return child(value.expressions.at(-1));
      default:
        return false;
    }
  };
  return source.all.filter((node): node is t.JSXOpeningElement => {
    if (node.type !== "JSXOpeningElement") return false;
    const attributes = node.attributes.filter((a): a is t.JSXAttribute =>
      a.type === "JSXAttribute"
    );
    const role = attributes.find((a) => property(a.name) === "role");
    const type = attributes.find((a) => property(a.name) === "type");
    const name = property(node.name);
    const factory = name &&
      source.value(source.binding(name, node.name)?.value);
    const imported = factory && factory.type === "CallExpression"
      ? source.imported(factory.callee)
      : undefined;
    const tags = (names: readonly string[]) =>
      names.includes(name ?? "") ||
      yields(source.attr(node, "component"), names) ||
      yields(source.attr(node, "as"), names) ||
      !!(factory && factory.type === "CallExpression" &&
        imported?.module === "@solidjs/web" && imported.name === "dynamic" &&
        yields(factory.arguments[0], names));
    const native = tags(["button"]) ||
      (tags(["input"]) && yields(type?.value, ["button", "submit", "reset"])) ||
      yields(role?.value, ["button", "menuitem", "tab"]);
    return native && !localAttachGesture(source, node);
  }).map((node) => node.loc!.start.line);
}

// M6 work packages are listed in m6-failures-feedback/plan.md and its addenda.
// The initial inventory is frozen at adoption; counts may only shrink.
const PENDING: Record<string, number> = {
  "packages/ui/components/ChoiceFrame.tsx": 2,
  "packages/ui/components/CommandMenu.tsx": 1,
  "packages/ui/components/ComposerNotice.tsx": 1,
  "packages/ui/components/DeletedSession.tsx": 2,
  "packages/ui/components/EdgeTriangle.tsx": 1,
  "packages/ui/components/FailureContent.tsx": 2,
  "packages/ui/components/FeedbackStatus.tsx": 1,
  "packages/ui/components/FittedActions.tsx": 2,
  "packages/ui/components/Form.tsx": 2,
  "packages/ui/components/FormDock.tsx": 4,
  "packages/ui/components/FormField.tsx": 3,
  "packages/ui/components/JumpToLatest.tsx": 1,
  "packages/ui/components/KeysHelp.tsx": 3,
  "packages/ui/components/ListPicker.tsx": 2,
  "packages/ui/components/ListRow.tsx": 2,
  "packages/ui/components/MessageActions.tsx": 1,
  "packages/ui/components/Palette.tsx": 1,
  "packages/ui/components/PermissionActivity.tsx": 1,
  "packages/ui/components/PermissionDock.tsx": 4,
  "packages/ui/components/PreferenceControls.tsx": 1,
  "packages/ui/components/PrimaryAction.tsx": 1,
  "packages/ui/components/ProjectChip.tsx": 2,
  "packages/ui/components/ProjectInbox.tsx": 4,
  "packages/ui/components/ProjectSessions.tsx": 1,
  "packages/ui/components/ProjectTabs.tsx": 3,
  "packages/ui/components/QuestionDock.tsx": 2,
  "packages/ui/components/RequestDismiss.tsx": 2,
  "packages/ui/components/RevertGroup.tsx": 2,
  "packages/ui/components/RightPanel.tsx": 1,
  "packages/ui/components/SavedBranches.tsx": 7,
  "packages/ui/components/SessionView.tsx": 1,
  "packages/ui/components/ServerIdentity.tsx": 1,
  "packages/ui/components/Settings.tsx": 2,
  "packages/ui/components/Sidebar.tsx": 4,
  "packages/ui/components/SidebarRow.tsx": 2, // Includes the existing project lamp action.
  "packages/ui/components/Tabs.tsx": 1,
  "packages/ui/components/ThemePicker.tsx": 2,
  "packages/ui/components/Timeline.tsx": 1,
  "packages/ui/components/Toasts.tsx": 2,
  "packages/ui/components/parts/FilePart.tsx": 1,
  "packages/ui/components/prompt/Autocomplete.tsx": 1,
  "packages/ui/components/prompt/Editor.tsx": 2,
  "packages/ui/components/prompt/PickerCatalogStatus.tsx": 1,
  "packages/ui/components/surface/Dialog.tsx": 1,
  "packages/ui/components/surface/Toast.tsx": 1,
  "packages/ui/features/forms.tsx": 1,
  "packages/ui/features/project-settings.tsx": 4,
  "packages/ui/features/projects.tsx": 1,
  "packages/ui/features/prompt/approvals.tsx": 1,
  "packages/ui/features/prompt/editor.tsx": 1,
  "packages/ui/features/prompt/skills.tsx": 1,
};

Deno.test("action-control architecture rejects direct and spread handlers, including role controls", () => {
  for (
    const text of [
      "<button onClick={run}/>",
      "<button {...handlers}/>",
      '<div role="menuitem" onClick={run}/>',
      '<span role="button" onKeyDown={run}/>',
      '<button type="submit">Save</button>',
      '<input type="button" value="Open"/>',
      '<input type="submit" value="Save"/>',
      '<input type="reset" value="Reset"/>',
      'import { dynamic as tag } from "@solidjs/web"; const kind = "button"; const Control = tag(() => editing ? "div" : kind); <Control {...props}/>',
      'import { dynamic } from "@solidjs/web"; const Control = dynamic(() => props.as ?? "button"); const Alias = Control; <Alias/>',
      '<Dynamic component="button" onClick={run}/>',
      '<div role={active ? "button" : undefined} onClick={run}/>',
    ]
  ) {
    assertEquals(actionControls("Fixture.tsx", text).length, 1);
  }
  assertEquals(
    actionControls(
      "Fixture.tsx",
      "<ActionButton action={owner}>Open</ActionButton>",
    ),
    [],
  );
  assertEquals(
    actionControls("Fixture.tsx", "<span onClick={stopPropagation}/>"),
    [],
  );
  assertEquals(
    actionControls(
      "Fixture.tsx",
      'import { dynamic } from "@solidjs/web"; const Label = dynamic(() => "span"); <Label/>',
    ),
    [],
  );
});

Deno.test("action-control architecture only exempts the local Attach file gesture", async () => {
  const attach = await Deno.readTextFile(attachPath);
  assertEquals(actionControls(attachPath, attach), []);
  assertEquals(actionControls("Other.tsx", attach).length, 1);
  for (
    const mutant of [
      attach.replace("onClick={open}", "onClick={props.run}"),
      attach.replace("const open = (", "const open = async ("),
      attach.replace(
        "fileInput?.click()",
        "queueMicrotask(() => fileInput?.click())",
      ),
      attach.replace("ref={fileInput}", "ref={props.ref}"),
      attach.replace(
        "props.registerOpener(open)",
        "props.registerOpener(props.run)",
      ),
      attach.replace("onClick={open}", "onClick={open} {...props}"),
      attach.replace(
        "    </>",
        "      <button onClick={props.run} />\n    </>",
      ),
    ]
  ) {
    assert(mutant !== attach);
    assertEquals(actionControls(attachPath, mutant).length, 1);
  }
});

Deno.test("action-control architecture has no new owner bypasses", async () => {
  const actual: Record<string, number> = {};
  for (const [path, text] of await productionSources()) {
    if (
      !/^(?:packages\/ui\/|web\/src\/)/.test(path) || !path.endsWith(".tsx")
    ) continue;
    if (path === "packages/ui/components/ActionButton.tsx") {
      assert(text.includes("props.action.run()"));
      assert(!text.includes("props.onClick"));
      continue;
    }
    if (path === "packages/ui/components/Disclosure.tsx") {
      assertEquals(actionControls(path, text).length, 1);
      continue;
    }
    const lines = actionControls(path, text);
    if (lines.length) actual[path] = lines.length;
  }
  console.log("ACTION CONTROL INVENTORY", JSON.stringify(actual));
  assertEquals(actual, PENDING);
});
