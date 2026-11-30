// SPDX-License-Identifier: LGPL-3.0-only
import * as css from "css-tree";
import { call, jsxKey, member, type ViewSource } from "./state-lint-source.ts";
import { literal, property, type t } from "./syntax.ts";

const ui = "packages/ui/components/";
const popover = `${ui}surface/Popover.tsx`;
const tooltipHost = `${ui}surface/TooltipHost.tsx`;
const prompt = `${ui}Prompt.tsx`;
const promptStyle = `${ui}Prompt.css`;
const overflowStyle = `${ui}OverflowRow.css`;
const takeovers = `${ui}ComposerTakeovers.tsx`;
const takeoverStyle = `${ui}ComposerTakeovers.css`;
const row = "otk-prompt-actions";
const slots = [
  "otk-prompt-fitted-slots",
  "otk-prompt-steer-slot",
  "otk-prompt-send-slot",
] as const;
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

function childRoot(s: ViewSource, child: t.Node) {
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
      "grid-template-columns":
        "[tools] auto [chips] minmax(0, 1fr) [steer] auto [send] auto",
      "grid-template-rows": "auto",
    },
  },
  [slots[0]]: {
    declarations: { "grid-column": "tools / steer", "grid-row": "1" },
  },
  [slots[1]]: { declarations: { "grid-column": "steer", "grid-row": "1" } },
  [slots[2]]: { declarations: { "grid-column": "send", "grid-row": "1" } },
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
      "grid-template-columns": "subgrid [leading] [value] []",
      "grid-template-rows": "auto",
    },
  },
  "otk-overflow-leading-slot": {
    declarations: { "grid-column": "leading", "grid-row": "1" },
  },
  "otk-overflow-value-slot": {
    declarations: { "grid-column": "value", "grid-row": "1" },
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
              /^grid(?:$|-auto|-template|-column|-row|-area)|^flex(?:-flow|-wrap)$/
                .test(key) ||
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

export function interactionRow(
  s: ViewSource,
  styles: ReadonlyMap<string, string>,
  emit: Emit,
) {
  const header = s.path === takeovers;
  if (s.path !== prompt && !header) return;
  const rowClass = header ? takeoverRow : row;
  const slotClasses = header ? takeoverSlots : slots;
  const stylesheet = header ? takeoverStyle : promptStyle;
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

  if (header) {
    if (children.some((slot) => slot && property(slot.name) !== "div")) {
      reject("reserve the destination and live tracks with native wrappers");
    }
    cssShape(styles, takeoverStyle, takeoverShape, reject);
    return;
  }

  const fit = children[0];
  if (fit) {
    const imported = s.importOrigin(fit.name);
    const split = attr(s, fit, "splitAt");
    const singleLine = attr(s, fit, "singleLine");
    const scrollRequired = attr(s, fit, "scrollRequired");
    if (
      imported?.module !== `${ui}OverflowRow.tsx` ||
      imported.name !== "default" ||
      !hasAttr(fit, "singleLine") ||
      (singleLine &&
        (singleLine.type !== "BooleanLiteral" || !singleLine.value)) ||
      !(literal(split) === "settings" ||
        s.ref(split)?.node.type === "StringLiteral") ||
      scrollRequired?.type !== "BooleanLiteral" || scrollRequired.value
    ) {
      reject(
        "only the shared single-line OverflowRow can span tools and chips",
      );
    }
  }
  for (const slot of children.slice(1)) {
    if (slot && property(slot.name) !== "div") {
      reject("reserve each trailing track with a native wrapper");
    }
  }
  cssShape(styles, promptStyle, promptShape, reject);
  if (styles.has(overflowStyle)) {
    cssShape(styles, overflowStyle, overflowShape, reject);
  }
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
