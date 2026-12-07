// SPDX-License-Identifier: LGPL-3.0-only
import * as css from "css-tree";
import { call, jsxKey, member, type ViewSource } from "./state-lint-source.ts";
import { literal, property, type t } from "./syntax.ts";

const ui = "packages/ui/components/";
const popover = `${ui}surface/Popover.tsx`;
const tooltipHost = `${ui}surface/TooltipHost.tsx`;
const prompt = `${ui}Prompt.tsx`;
const footer = `${ui}prompt/footer/`;
const footerPath = `${footer}ComposerFooter.tsx`;
const controlsPath = `${footer}ControlsGroup.tsx`;
const settingsPath = `${footer}SettingsGroup.tsx`;
const overflowStyle = `${ui}OverflowRow.css`;
const takeovers = `${ui}ComposerTakeovers.tsx`;
const takeoverStyle = `${ui}ComposerTakeovers.css`;
const row = "otk-prompt-actions";
const slots = [
  "otk-composer-attach-slot",
  "otk-composer-terminal-slot",
  "otk-composer-submit-slot",
] as const;
const controlsRow = "otk-composer-controls";
const leaves = [
  "AttachControl",
  "TerminalControl",
  "SubmitControl",
  "ModeControl",
  "AgentPicker",
  "EffortControl",
];
const takeoverRow = "otk-composer-activity-line";
const takeoverSlots = ["otk-composer-route", "otk-composer-live-slot"] as const;
type Emit = (node: t.Node, operation: string) => void;

function attr(s: ViewSource, node: t.JSXOpeningElement, key: string) {
  const value = s.attr(node, key);
  return value?.type === "JSXExpressionContainer" ? value.expression : value;
}

function hasAttr(node: t.JSXOpeningElement, key: string) {
  return node.attributes.some((a) =>
    a.type === "JSXAttribute" && jsxKey(a) === key
  );
}

function childRoot(s: ViewSource, child: t.Node | undefined) {
  if (!child) return;
  let output = child;
  if (output.type === "JSXExpressionContainer") output = output.expression;
  if (call(output) && output.callee.type === "ArrowFunctionExpression") {
    const outputs = s.output(output.callee);
    if (outputs.length === 1) output = outputs[0];
  }
  return output.type === "JSXElement" ? output.openingElement : undefined;
}

/** Only literal/base-class arrays bind the reservation, not branch-dependent classes. */
function baseClass(s: ViewSource, n: t.JSXOpeningElement) {
  const classes = attr(s, n, "class");
  return literal(
    classes?.type === "ArrayExpression" ? classes.elements[0] : classes,
  );
}

const compact = (value: string) => value.replaceAll(/\s+/g, "");

type Shape = Record<string, {
  selector?: string;
  declarations: Record<string, string>;
}>;
const promptShape: Shape = {
  [row]: {
    declarations: {
      display: "grid",
      "grid-template-columns": "minmax(0, 1fr) max-content",
      "grid-template-rows": "auto",
    },
  },
};
const controlShape: Shape = {
  [controlsRow]: { declarations: { display: "flex", "flex-wrap": "nowrap" } },
  ...Object.fromEntries(
    slots.map((
      slot,
    ) => [slot, { declarations: { display: "grid", flex: "none" } }]),
  ),
};
const takeoverShape: Shape = {
  [takeoverRow]: {
    declarations: {
      display: "grid",
      "grid-template-columns":
        "[route] fit-content(var(--composer-route-limit)) [live] minmax(0, 1fr)",
      "grid-template-rows": "auto",
    },
  },
  [takeoverSlots[0]]: {
    declarations: { "grid-column": "route", "grid-row": "1" },
  },
  [takeoverSlots[1]]: {
    declarations: {
      "grid-column": "live",
      "grid-row": "1",
      display: "flex",
      "flex-wrap": "nowrap",
    },
  },
  "otk-composer-live-controls": {
    declarations: { display: "flex", "flex-wrap": "nowrap" },
  },
};
const overflowShape: Shape = {
  "otk-overflow-row": {
    selector: ".otk-overflow-row.is-split",
    declarations: {
      "grid-template-columns": "subgrid [leading] [trailing] []",
      "grid-template-rows": "auto",
    },
  },
  "otk-overflow-leading-slot": {
    declarations: { "grid-column": "leading", "grid-row": "1" },
  },
  "otk-overflow-trailing-slot": {
    declarations: { "grid-column": "trailing", "grid-row": "1" },
  },
};

/** Parse nested/media/container selectors too. A responsive override cannot replace a track. */
function cssShape(
  styles: ReadonlyMap<string, string>,
  path: string,
  shape: Shape,
  reject: (operation: string) => void,
) {
  const witnessed = new Set<string>();
  for (const [file, source] of styles) {
    if (!Object.keys(shape).some((name) => source.includes(`.${name}`))) {
      continue;
    }
    let ast: css.CssNode;
    try {
      ast = css.parse(source);
    } catch {
      reject(`cannot parse slot styles in ${file}`);
      continue;
    }
    css.walk(ast, function (rule) {
      if (rule.type !== "Rule" || rule.prelude.type !== "SelectorList") return;
      for (const selector of rule.prelude.children) {
        const names = new Set<string>();
        css.walk(selector, (node) => {
          if (
            node.type === "ClassSelector" && Object.hasOwn(shape, node.name)
          ) names.add(node.name);
        });
        for (const name of names) {
          const { selector: qualified, declarations } = shape[name];
          const fullSelector = css.generate(selector);
          if (
            qualified &&
            (!fullSelector.includes(".is-split") ||
              fullSelector.includes(":not(.is-split)"))
          ) continue;
          for (const declaration of rule.block.children) {
            if (declaration.type !== "Declaration") continue;
            const key = declaration.property.toLowerCase();
            const val = compact(css.generate(declaration.value));
            if (key === "--composer-route-limit" && name === takeoverRow) {
              const condition = this.atrule;
              if (
                file !== path || fullSelector !== `.${name}` ||
                declaration.important ||
                condition && (condition.name !== "container" ||
                    !condition.prelude ||
                    !/^composer-activity\s*\(inline-size\s*<\s*[\d.]+em\)$/
                      .test(
                        css.generate(condition.prelude),
                      )) ||
                !/^[1-9]\d?%$/.test(val)
              ) {
                reject(
                  `${file}: ${fullSelector} must size the route by width alone`,
                );
              }
              continue;
            }
            if (
              Object.hasOwn(declarations, key) &&
              val === compact(declarations[key]) && !declaration.important
            ) {
              if (
                file === path && fullSelector === (qualified ?? `.${name}`) &&
                !this.atrule
              ) {
                witnessed.add(`${name}:${key}`);
              }
              continue;
            }
            if (
              /^grid(?:$|-auto|-template|-column|-row|-area)|^flex(?:-flow|-wrap)$|^order$/
                .test(key) ||
              Object.hasOwn(declarations, "flex") &&
                /^flex(?:-(?:basis|grow|shrink))?$/.test(key) ||
              key === "all" ||
              key === "display" && ["none", "contents"].includes(val) ||
              key === "display" && Object.hasOwn(declarations, key) ||
              key === "visibility" && val !== "visible" ||
              key === "position" && /^(?:absolute|fixed)$/.test(val) ||
              qualified && /^(?:container(?:-type)?|contain)$/.test(key) ||
              /^(?:block-size|height|inline-size|width|max-.+size)$/.test(
                  key,
                ) && /^0(?:px|%)?$/.test(val)
            ) reject(`${file}: ${fullSelector} changes ${key}`);
          }
        }
      }
    });
  }
  for (const [name, { declarations }] of Object.entries(shape)) {
    for (const key of Object.keys(declarations)) {
      if (!witnessed.has(`${name}:${key}`)) {
        reject(`${path}: missing ${name} ${key}`);
      }
    }
  }
}

function persistentRow(s: ViewSource, row: t.JSXElement): boolean {
  const owner = s.function(row);
  if (!owner) return false;
  const output = s.output(owner);
  if (output.length !== 1) return false;
  for (let node: t.Node | undefined = row; node; node = s.parent.get(node)) {
    if (node !== row && node.type !== "JSXFragment") return false;
    if (node === output[0]) return true;
  }
  return false;
}

export function interactionRow(
  s: ViewSource,
  styles: ReadonlyMap<string, string>,
  emit: Emit,
) {
  const header = s.path === takeovers;
  if (!header) {
    composerRow(s, styles, emit);
    return;
  }
  const rowClass = takeoverRow;
  const slotClasses = takeoverSlots;
  const stylesheet = takeoverStyle;
  const roots = s.all.filter((n): n is t.JSXElement =>
    n.type === "JSXElement" && baseClass(s, n.openingElement) === rowClass
  );
  if (roots.length !== 1) {
    if (styles.has(stylesheet)) {
      emit(s.all[0], `declare one persistent ${rowClass} row`);
    }
    return;
  }
  const [owner] = roots;
  const reject = (operation: string) => emit(owner.openingElement, operation);
  const children = owner.children.filter((child) =>
    !(child.type === "JSXText" && !child.value.trim()) &&
    !(child.type === "JSXExpressionContainer" &&
      child.expression.type === "JSXEmptyExpression")
  ).map((child) => childRoot(s, child));
  const mayCollapse = (node: t.JSXOpeningElement) =>
    node.attributes.some((a) =>
      a.type === "JSXSpreadAttribute" ||
      ["hidden", "style", "classList"].includes(jsxKey(a))
    );
  if (
    mayCollapse(owner.openingElement) ||
    children.length !== slotClasses.length ||
    children.some((node, i) =>
      !node || baseClass(s, node) !== slotClasses[i] || mayCollapse(node)
    )
  ) {
    reject(
      `mount the ${slotClasses.join(", ")} wrappers outside state branches`,
    );
  }

  if (children.some((slot) => slot && property(slot.name) !== "div")) {
    reject("reserve the destination and live tracks with native wrappers");
  }
  cssShape(styles, takeoverStyle, takeoverShape, reject);
}

function composerRow(
  s: ViewSource,
  styles: ReadonlyMap<string, string>,
  emit: Emit,
) {
  const root = s.path === footerPath;
  const controls = s.path === controlsPath;
  const permissionsToggle = "packages/ui/features/prompt/approvals.tsx";
  const leaf = s.path === permissionsToggle ||
    leaves.some((name) => s.path === `${footer}${name}.tsx`);
  const named = (node: t.JSXOpeningElement | undefined, path: string) => {
    const origin = node && s.importOrigin(node.name);
    return origin?.module === path && origin.name === "default";
  };
  const jsx = s.all.filter((n): n is t.JSXElement => n.type === "JSXElement");
  const children = (element: t.JSXElement) =>
    element.children.filter((child) =>
      !(child.type === "JSXText" && !child.value.trim()) &&
      !(child.type === "JSXExpressionContainer" &&
        child.expression.type === "JSXEmptyExpression")
    );
  const badAttribute = (node: t.JSXOpeningElement) =>
    node.attributes.some((a) =>
      a.type === "JSXSpreadAttribute" ||
      ["hidden", "style", "classList", "inert"].includes(jsxKey(a))
    );
  if (s.path === prompt) {
    if (!jsx.some((n) => named(n.openingElement, footerPath))) {
      emit(s.all[0], "Prompt must mount ComposerFooter");
    }
    if (styles.has(overflowStyle)) {
      cssShape(
        styles,
        overflowStyle,
        overflowShape,
        (message) => emit(s.all[0], message),
      );
    }
  }
  if (root || controls || s.path === settingsPath || s.path === prompt) {
    for (const node of s.all) {
      if (
        (node.type === "ImportDeclaration" &&
          /(?:OverflowRow|fitOverflow)/.test(node.source.value)) ||
        ((node.type === "Identifier" || node.type === "StringLiteral") &&
          /^(?:ResizeObserver|MutationObserver|fitOverflow|getBoundingClientRect|getClientRects|offsetWidth|clientWidth|scrollWidth)$/
            .test(property(node) ?? ""))
      ) {
        emit(node, "Composer groups must not be measured or folded together");
      }
    }
  }
  if (leaf) {
    for (const node of s.all) {
      if (
        node.type !== "ImportDeclaration" &&
        node.type !== "ExportNamedDeclaration" &&
        node.type !== "ExportAllDeclaration"
      ) continue;
      const source = node.source?.value;
      if (!source) continue;
      if (
        source.startsWith("@otk/client") ||
        /(?:^|\/)(?:registries|features|shell|terminal|state|footer)\//.test(
          source,
        ) || (source.endsWith(".tsx") && !source.startsWith("../"))
      ) {
        emit(
          node,
          "Footer leaves take data and callbacks, not owners, parents or siblings",
        );
      }
    }
  }
  if (!root && !controls) return;
  const cls = root ? row : controlsRow;
  const rows = jsx.filter((n) => baseClass(s, n.openingElement) === cls);
  if (
    rows.length !== 1 || badAttribute(rows[0].openingElement) ||
    !persistentRow(s, rows[0])
  ) {
    emit(s.all[0], `Mount one persistent ${cls} row`);
    return;
  }
  const items = children(rows[0]);
  const reject = (message: string) => emit(rows[0].openingElement, message);
  if (root) {
    if (
      items.length !== 2 ||
      ["SettingsGroup", "ControlsGroup"].some((name, i) =>
        !named(childRoot(s, items[i]), `${footer}${name}.tsx`)
      )
    ) {
      reject(
        "ComposerFooter must declare SettingsGroup then ControlsGroup directly",
      );
    }
    cssShape(styles, `${footer}ComposerFooter.css`, promptShape, reject);
    return;
  }
  if (
    items.length !== slots.length || items.some((item, i) => {
      if (item.type !== "JSXElement") return true;
      const node = item.openingElement;
      if (
        property(node.name) !== "div" || baseClass(s, node) !== slots[i] ||
        badAttribute(node)
      ) return true;
      const contents = children(item);
      if (contents.length !== 1) return true;
      const name = `${footer}${leaves[i]}.tsx`;
      if (i === 2) return !named(childRoot(s, contents[0]), name);
      const branch = contents[0];
      if (
        branch.type !== "JSXElement" ||
        property(branch.openingElement.name) !== "Show"
      ) return true;
      const condition = attr(s, branch.openingElement, "when");
      if (
        !member(condition) || property(condition.object) !== "props" ||
        s.key(condition) !== (i === 0 ? "attach" : "terminal")
      ) return true;
      const [render] = children(branch);
      if (
        !render || render.type !== "JSXExpressionContainer" ||
        render.expression.type !== "ArrowFunctionExpression"
      ) return true;
      const [result] = s.output(render.expression);
      return result?.type !== "JSXElement" ||
        !named(result.openingElement, name);
    })
  ) {
    reject(
      "Mount fixed Attach, Terminal and Submit slots in order; only owner availability may hide content",
    );
  }
  cssShape(styles, `${footer}ControlsGroup.css`, controlShape, reject);
}

function opensThroughOwner(s: ViewSource, node: t.JSXOpeningElement): boolean {
  const fn = s.localFunction(attr(s, node, "onBeforeToggle"));
  if (
    !fn || fn.type !== "ArrowFunctionExpression" ||
    fn.body.type !== "BlockStatement"
  ) return false;
  const [branch] = fn.body.body;
  const event = fn.params[0];
  if (
    event?.type !== "Identifier" || branch?.type !== "IfStatement" ||
    branch.test.type !== "BinaryExpression" || branch.test.operator !== "===" ||
    literal(branch.test.right) !== "open" || !member(branch.test.left) ||
    branch.test.left.object.type !== "Identifier" ||
    branch.test.left.object.name !== event.name ||
    property(branch.test.left.property) !== "newState" ||
    branch.consequent.type !== "BlockStatement"
  ) return false;
  const [join, end] = branch.consequent.body;
  if (
    join?.type !== "ExpressionStatement" ||
    join.expression.type !== "AssignmentExpression" ||
    !call(join.expression.right) || end?.type !== "ReturnStatement"
  ) return false;
  const admission = join.expression.right;
  const owner = s.localFunction(admission.callee);
  const [input, layer] = admission.arguments;
  if (!input || layer?.type !== "ObjectExpression") return false;
  return owner?.type === "FunctionDeclaration" &&
    owner.id?.name === "beforePopoverOpens" &&
    s.parent.get(owner)?.type === "Program" &&
    property(input) === event.name &&
    ["panel", "origin", "kind", "dismiss"].every((key) =>
      layer.properties.some((part) =>
        part.type === "ObjectProperty" && property(part.key) === key
      )
    );
}

export function helpAdmission(s: ViewSource, emit: Emit) {
  for (const node of s.all) {
    if (node.type !== "JSXOpeningElement") continue;
    if (
      s.path === popover && hasAttr(node, "popover") &&
      !opensThroughOwner(s, node)
    ) {
      emit(node, "route native opening synchronously through the layer owner");
    }
    const imported = s.importOrigin(node.name);
    if (
      imported?.module !== popover || imported.name !== "default" ||
      s.path === tooltipHost
    ) continue;
    if (
      hasAttr(node, "tooltipOnly") ||
      node.attributes.some((part) =>
        part.type === "JSXSpreadAttribute" &&
        [...s.flow(part.argument)].some((n) =>
          n.type === "ObjectProperty" && property(n.key) === "tooltipOnly"
        )
      )
    ) emit(node, "only TooltipHost may create manual action help");
  }
}
