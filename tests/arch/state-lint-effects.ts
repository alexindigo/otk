// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, modulePath, ViewSource } from "./state-lint-source.ts";
import {
  terminalAsset,
  terminalLayout,
  terminalListener,
  terminalSchedule,
} from "./state-lint-terminal.ts";
import { nodes, type t } from "./syntax.ts";
import {
  transcriptLayout,
  transcriptSchedule,
} from "./state-lint-transcript-effects.ts";

type Port = readonly [
  file: string,
  symbol: string,
  operations: string,
  witness?: string,
];
// These are capability sites, not a feature-directory waiver. Operation and
// nearest named effect (including named nested effects) must both match.
const layout: Port[] = [
  [
    "components/OverflowRow.tsx",
    "measure",
    "getBoundingClientRect|getComputedStyle",
  ],
  ["components/OverflowRow.tsx", "OverflowRow", "ResizeObserver", "disconnect"],
  [
    "components/MetaRow.tsx",
    "fit|fitItems|compact",
    "getBoundingClientRect|getComputedStyle|clientWidth",
  ],
  ["components/MetaRow.tsx", "MetaRow", "ResizeObserver", "disconnect"],
  [
    "components/VirtualList.tsx",
    "VirtualList|contentOffset|topOf|capture|reconcile|measure|visibleRange|revealElement|selectAll|position|calculate|edge|setup",
    "getBoundingClientRect|clientWidth|clientTop|clientHeight|scrollTop|scrollWidth|ResizeObserver",
  ],
  [
    "components/ScrollRegion.tsx",
    "Bar|geometry|apply|coordinate|update",
    "getBoundingClientRect|getComputedStyle|clientWidth|clientHeight|scrollWidth|scrollHeight|scrollTop|scrollLeft",
  ],
  ["components/ScrollRegion.tsx", "Bar", "ResizeObserver", "disconnect"],
  [
    "components/ContextMenu.tsx",
    "keyboard|openAtFocus",
    "getBoundingClientRect",
  ],
  [
    "components/viewport.ts",
    "clamp|atTail|capture|applyPosition|externalPosition|apply|scroll|down|createViewportPosition|followViewport",
    "getBoundingClientRect|scrollTop|scrollHeight|clientHeight|clientWidth|clientLeft",
  ],
  [
    "components/viewport.ts",
    "sourceViewport|createViewportPosition",
    "IntersectionObserver|ResizeObserver",
    "disconnect",
  ],
  [
    "components/row-reorder.ts",
    "candidate|tick",
    "getBoundingClientRect|scrollTop",
  ],
  [
    "state/panel-presentation.ts",
    "measure",
    "getBoundingClientRect|getComputedStyle",
  ],
  [
    "state/panel-presentation.ts",
    "createPanelPresentation",
    "ResizeObserver",
    "disconnect",
  ],
];
const lifetime: Port[] = [
  [
    "components/OverflowRow.tsx",
    "OverflowRow|clicked",
    "addEventListener:(?:pointerup|pointercancel|click)|setTimeout",
    "removeEventListener",
  ],
  [
    "components/ScrollRegion.tsx",
    "ScrollRegion",
    "addEventListener:scroll",
    "removeEventListener",
  ],
  [
    "components/ScrollRegion.tsx",
    "ScrollRegion|wake",
    "setTimeout",
    "clearTimeout",
  ],
  [
    "components/VirtualList.tsx",
    "VirtualList",
    "addEventListener:(?:scroll|otk-context-retain|otk-viewport-reveal|keydown|selectionchange)",
    "removeEventListener",
  ],
  [
    "components/ContextMenu.tsx",
    "ContextMenu|schedule|open|defer",
    "addEventListener:(?:contextmenu|pointerdown|pointerup|pointercancel|keydown)|setTimeout",
    "removeEventListener",
  ],
  [
    "keyboard/focus.ts",
    "install|start|focusOwner|createFocusOwner|reactivate|restore|deactivate",
    "addEventListener:(?:pointerdown|keydown|focusin|pointerup|pointercancel|visibilitychange|focus|blur)|requestAnimationFrame|setTimeout",
    "removeEventListener",
  ],
  [
    "keyboard/dispatcher.ts",
    "install|start|listen|attach|createKeyboard",
    "addEventListener:keydown",
    "removeEventListener",
  ],
  [
    "shell/notifications.ts",
    "start|observe|install",
    "addEventListener:(?:focus|blur|visibilitychange)",
    "removeEventListener",
  ],
  [
    "state/shell.ts",
    "createShellState",
    "addEventListener:(?:beforeunload|visibilitychange|focus|blur)",
    "removeEventListener",
  ],
  [
    "clipboard.ts",
    "copyWithTextarea|bindSourceSelectionCopy",
    "addEventListener:copy",
    "removeEventListener",
  ],
  [
    "components/viewport.ts",
    "createViewportPosition",
    "addEventListener:(?:scroll|scrollend|wheel|pointerdown|pointermove|touchstart|touchmove|keydown|pointerup|pointercancel|touchend|touchcancel)",
    "removeEventListener",
  ],
  [
    "components/viewport.ts",
    "createViewportPosition",
    "MutationObserver",
    "disconnect",
  ],
  [
    "components/viewport.ts",
    "schedule",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ],
  [
    "components/surface/Popover.tsx",
    "show",
    "addEventListener:keydown",
    "removeEventListener",
  ],
  ["components/surface/Popover.tsx", "show", "MutationObserver", "disconnect"],
];

function owns(
  ports: Port[],
  s: ViewSource,
  node: t.Node,
  operation: string,
): boolean {
  const fn = [...s.functions(node)].find((f) => s.functionName(f));
  if (!fn) return false;
  const name = s.functionName(fn)!;
  return ports.some(([path, symbol, allowed, cleanup]) => {
    if (
      s.path !== `packages/ui/${path}` ||
      !new RegExp(`^(?:${symbol})$`).test(name) ||
      !new RegExp(`^(?:${allowed})$`).test(operation)
    ) return false;
    if (!cleanup) return true;
    // Cleanup must exist as a live operation in the owning lifetime. This does
    // not prove run order or equality of all runtime targets.
    return [...s.functions(node)].some((f) =>
      s.all.some((n) =>
        call(n) &&
        n.start! >= f.start! && n.end! <= f.end! && s.live(n) &&
        (s.global(n.callee) === cleanup ||
          s.ref(n.callee)?.keys.at(-1) === cleanup)
      )
    );
  });
}

const geometry =
  /^(?:offset|client|scroll)(?:Width|Height|Top|Left|Right|Bottom)$|^(?:clientLeft|clientTop)$/;
const rect = /^(?:getBoundingClientRect|getClientRects)$/;
const measure = /^(?:ResizeObserver|IntersectionObserver)$/;
const timer =
  /^(?:setTimeout|setInterval|requestAnimationFrame|requestIdleCallback|queueMicrotask)$/;
const domType =
  /^(?:HTML\w*Element|SVG\w*Element|Element|Node|Document|Window|EventTarget|MediaQueryList|FontFaceSet|DOMRect(?:ReadOnly)?)$/;

function domPort(s: ViewSource, n: t.Node, typeName: string): boolean {
  const type = s.typeOf(n);
  return type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" && type.typeName.name === typeName &&
    !s.binding(typeName, type.typeName) && !s.declaresType(typeName);
}

function enclosingFunction(s: ViewSource, fn: t.Node): t.Node | undefined {
  const parent = s.parent.get(fn);
  return parent && s.function(parent);
}

function sameReference(s: ViewSource, a: t.Node, b: t.Node): boolean {
  const first = s.ref(a), second = s.ref(b);
  if (!first || !second || first.keys.join("\0") !== second.keys.join("\0")) {
    return false;
  }
  if (first.node === second.node) return true;
  if (
    first.node.type !== "Identifier" || second.node.type !== "Identifier" ||
    first.node.name !== second.node.name
  ) return false;
  return s.binding(first.node.name, first.node) ===
    s.binding(second.node.name, second.node);
}

/** These small native ports prove the destination of the operation, not just
 * its location. In particular, their measurements cannot choose a product fact. */
function layoutPort(
  s: ViewSource,
  n: t.Node,
  operation: string,
): boolean {
  if (
    operation === "getClientRects" && s.path === "packages/ui/clipboard.ts" &&
    call(n) && member(n.callee) && domPort(s, n.callee.object, "Range")
  ) {
    const spread = s.parent.get(n), array = spread && s.parent.get(spread);
    const some = array && s.parent.get(array), hit = some && s.parent.get(some);
    // Native selection hit testing returns a boolean, never publishes a domain
    // fact or writes layout. Require the range collection to be used by that query.
    return spread?.type === "SpreadElement" &&
      array?.type === "ArrayExpression" &&
      array.elements.length === 1 && member(some) && s.key(some) === "some" &&
      call(hit) && s.parent.get(hit)?.type === "ReturnStatement" &&
      s.functionName(s.function(n) ?? n) === "selectionRectContains";
  }
  if (
    operation === "getComputedStyle" &&
    s.path === "packages/ui/components/hover-intent.ts" &&
    call(n) && !!n.arguments[0] && domPort(s, n.arguments[0], "HTMLElement")
  ) {
    const fn = s.function(n);
    // Only the hover-delay CSS token snapshot is owned here. A second style
    // read, or using the snapshot to drive component layout, is not authorized.
    const keyUse = [...nodes(fn ?? n)].filter((entry) =>
      member(entry) && s.ref(entry.object)?.node === n
    );
    return !!fn && s.functionName(fn) === "hoverIntent" &&
      keyUse.length === 1 &&
      member(keyUse[0]) && s.key(keyUse[0]) === "getPropertyValue" &&
      s.functionName(s.function(keyUse[0]) ?? keyUse[0]) === "delay";
  }
  if (s.path === "packages/ui/components/VirtualList.tsx") {
    const fn = s.function(n);
    const receiver = call(n) && member(n.callee)
      ? n.callee.object
      : member(n)
      ? n.object
      : undefined;
    if (
      fn?.type === "ObjectMethod" && fn.params.length === 1 && receiver &&
      domPort(s, receiver, "HTMLElement") &&
      sameReference(s, receiver, fn.params[0])
    ) {
      const object = s.parent.get(fn), owner = object && s.parent.get(object);
      const read = fn.body.body[0];
      const dimensions: Record<string, string> = {
        bounds: "getBoundingClientRect",
        position: "scrollTop",
        inset: "clientTop",
        height: "clientHeight",
      };
      return owner?.type === "VariableDeclarator" &&
        owner.id.type === "Identifier" && owner.id.name === "windowGeometry" &&
        operation === dimensions[s.functionName(fn) ?? ""] &&
        fn.body.body.length === 1 && read?.type === "ReturnStatement" &&
        read.argument === n;
    }
    // A font/width key only identifies the browser measurements it invalidates.
    if (
      operation === "getComputedStyle" && call(n) && n.arguments[0] &&
      domPort(s, n.arguments[0], "HTMLElement") &&
      fn?.type === "FunctionDeclaration" &&
      fn.id?.name === "windowMetrics" && fn.params.length === 2 &&
      fn.body?.body.length === 1
    ) {
      const output = fn.body.body[0];
      const key = output.type === "ReturnStatement"
        ? output.argument
        : undefined;
      const font = key?.type === "TemplateLiteral"
        ? key.expressions[0]
        : undefined;
      return key?.type === "TemplateLiteral" && key.expressions.length === 2 &&
        member(font) && font.object === n && s.key(font) === "fontSize" &&
        sameReference(s, key.expressions[1], fn.params[1]);
    }
  }
  if (!call(n) || !member(n.callee)) return false;
  const fn = s.function(n);
  if (fn?.type !== "FunctionDeclaration" || !fn.body) return false;
  const receiver = n.callee.object;
  if (
    !domPort(s, receiver, "HTMLElement") || !fn.params[0] ||
    !sameReference(s, receiver, fn.params[0])
  ) return false;
  const body = fn.body.body;
  if (
    s.path === "packages/ui/keyboard/focus.ts" &&
    operation === "getClientRects" && body.length === 1
  ) {
    const length = s.parent.get(n), comparison = length && s.parent.get(length);
    return !!length && member(length) && s.key(length) === "length" &&
      comparison?.type === "BinaryExpression" && comparison.left === length &&
      comparison.operator === "!==" &&
      comparison.right.type === "NumericLiteral" &&
      comparison.right.value === 0 && body[0].type === "ReturnStatement" &&
      body[0].argument === comparison;
  }
  if (
    s.path !== "packages/ui/components/surface/Popover.tsx" ||
    operation !== "getBoundingClientRect" || fn.id?.name !== "anchorBounds" ||
    fn.params.length !== 1 || n.arguments.length || body.length !== 1 ||
    body[0].type !== "ReturnStatement" || body[0].argument !== n
  ) return false;
  const type = fn.returnType?.type === "TSTypeAnnotation"
    ? fn.returnType.typeAnnotation
    : undefined;
  return type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" && type.typeName.name === "DOMRect" &&
    !s.declaresType("DOMRect") && !s.binding("DOMRect", type.typeName);
}

function nativeLifetime(
  s: ViewSource,
  n: t.Node,
  operation: string,
): boolean {
  if (operation === "MutationObserver" && n.type === "NewExpression") {
    return observedLayout(s, n);
  }
  if (!call(n)) return false;
  if (
    operation === "requestAnimationFrame" &&
    s.path === "packages/ui/components/VirtualList.tsx"
  ) {
    return windowFrame(s, n);
  }
  if (operation === "setTimeout" && ownedTimer(s, n)) return true;
  if (
    s.path === "packages/ui/components/hover-intent.ts" &&
    /^addEventListener:(?:mouseenter|mousemove|mouseleave|focusin|focusout)$/
      .test(operation)
  ) {
    const fn = s.function(n);
    return !!fn && s.functionName(fn) === "bind" &&
      pairedListener(s, n, nodes(fn));
  }
  if (
    operation === "queueMicrotask" && s.path === "packages/ui/keyboard/focus.ts"
  ) {
    const fn = s.function(n), callback = n.arguments[0];
    return fn?.type === "FunctionDeclaration" &&
      fn.id?.name === "afterFocusLayout" && fn.params.length === 1 &&
      callback?.type === "Identifier" && n.arguments.length === 1 &&
      sameReference(s, callback, fn.params[0]) && fn.body?.body.length === 1 &&
      fn.body.body[0].type === "ExpressionStatement" &&
      fn.body.body[0].expression === n;
  }
  if (
    operation !== "addEventListener:change" ||
    s.path !== "packages/ui/theme/engine.ts" ||
    !member(n.callee)
  ) return false;
  const source = s.ref(n.callee.object), fn = s.function(n);
  if (
    !source || !call(source.node) || source.keys.length ||
    !member(source.node.callee) || s.key(source.node.callee) !== "matchMedia" ||
    s.ref(source.node.callee.object)?.keys.join(".") !== "defaultView" ||
    !domPort(s, s.ref(source.node.callee.object)!.node, "Document") ||
    s.staticKey(source.node.arguments[0]) !== "(prefers-color-scheme: dark)" ||
    fn?.type !== "ObjectMethod" || fn.params.length !== 1 ||
    !n.arguments[1] || !sameReference(s, n.arguments[1], fn.params[0]) ||
    fn.body.body.length !== 2 || fn.body.body[1].type !== "ReturnStatement"
  ) return false;
  return pairedListener(s, n, nodes(fn.body.body[1]));
}

/** A paint wait belongs to the measured window only if both completion and
 * window teardown retire the same handle and settle its waiter. */
function windowFrame(
  s: ViewSource,
  n: t.CallExpression | t.OptionalCallExpression,
): boolean {
  const frame = [...s.functions(n)].find((fn) =>
      s.functionName(fn) === "frame"
    ),
    window = frame && enclosingFunction(s, frame);
  const id = s.parent.get(n);
  if (
    !frame || !window || s.functionName(window) !== "VirtualList" ||
    id?.type !== "VariableDeclarator" || id.id.type !== "Identifier"
  ) return false;
  const registered = [...nodes(frame)].find((node) =>
    call(node) && member(node.callee) && s.key(node.callee) === "set" &&
    node.arguments.length === 2 && s.ref(node.arguments[0])?.node === n
  );
  if (!call(registered) || !member(registered.callee)) return false;
  const waits = registered.callee.object;
  const callback = s.localFunction(n.arguments[0]);
  const handle = id.id;
  if (
    !callback ||
    ![...nodes(callback)].some((node) =>
      call(node) && member(node.callee) && s.key(node.callee) === "delete" &&
      sameReference(s, node.callee.object, waits) &&
      node.arguments[0]?.type === "Identifier" &&
      s.binding(node.arguments[0].name, node.arguments[0])?.declaration ===
        handle
    )
  ) return false;
  return [...nodes(window)].some((node) =>
    node.type === "ForOfStatement" && sameReference(s, node.right, waits) &&
    node.left.type === "VariableDeclaration" &&
    node.left.declarations[0].id.type === "ArrayPattern" &&
    (() => {
      const [handle, resolve] = node.left.declarations[0].id.elements;
      const cleanup = s.function(node),
        parent = cleanup && s.parent.get(cleanup);
      const commands = [...nodes(node.body)].filter(call).filter((c) =>
        s.live(c)
      );
      return !!handle && !!resolve && call(parent) &&
        s.importOrigin(parent.callee)?.module === "solid-js" &&
        s.importOrigin(parent.callee)?.name === "onCleanup" &&
        commands.some((c) =>
          s.global(c.callee) === "cancelAnimationFrame" &&
          !!c.arguments[0] && sameReference(s, c.arguments[0], handle)
        ) &&
        commands.some((c) => sameReference(s, c.callee, resolve));
    })()
  );
}

/** A measured layout observer is tied to its actual observe/disconnect handle. */
function observedLayout(s: ViewSource, n: t.NewExpression): boolean {
  const owner = [...s.functions(n)].find((fn) =>
    (s.path === "packages/ui/components/VirtualList.tsx" &&
      s.functionName(fn) === "VirtualList") ||
    (s.path === "packages/ui/components/MetaRow.tsx" &&
      s.functionName(fn) === "MetaRow")
  );
  const id = s.parent.get(n);
  const scope = s.function(n);
  if (
    !owner || !scope || id?.type !== "VariableDeclarator" || id.init !== n ||
    !n.arguments[0] || !s.localFunction(n.arguments[0])
  ) return false;
  const at = (key: string, other: t.Node) =>
    call(other) && member(other.callee) && s.live(other) &&
    s.key(other.callee) === key && s.ref(other.callee.object)?.node === n;
  return [...nodes(scope)].some((other) => at("observe", other)) &&
    [...nodes(scope)].some((other) =>
      at("disconnect", other) &&
      [...s.functions(other)].some((cleanup) =>
        s.parent.get(cleanup)?.type === "ReturnStatement"
      )
    );
}

function ownedTimer(
  s: ViewSource,
  n: t.CallExpression | t.OptionalCallExpression,
): boolean {
  const assignment = s.parent.get(n);
  if (assignment?.type !== "AssignmentExpression" || assignment.right !== n) {
    return false;
  }
  const functions = [...s.functions(n)];
  const effect = functions.find((fn) => s.functionName(fn));
  const name = effect && s.functionName(effect);
  const owner = functions.find((fn) =>
    s.path === "packages/ui/components/StatusLight.tsx" &&
      name === "StatusLight" &&
      s.functionName(fn) === "StatusLight" ||
    s.path === "packages/ui/components/ContextMenu.tsx" && name === "finish" &&
      s.functionName(fn) === "ContextMenu" ||
    s.path === "packages/ui/components/hover-intent.ts" &&
      (name === "tick" || name === "rest" || name === "leave") &&
      s.functionName(fn) === "hoverIntent"
  );
  if (!owner) return false;
  return [...nodes(owner)].some((other) =>
    call(other) && s.global(other.callee) === "clearTimeout" && s.live(other) &&
    !!other.arguments[0] &&
    sameReference(s, other.arguments[0], assignment.left) &&
    [...s.functions(other)].some((fn) => {
      const parent = s.parent.get(fn);
      return parent?.type === "ReturnStatement" ||
        call(parent) && s.importOrigin(parent.callee)?.module === "solid-js" &&
          s.importOrigin(parent.callee)?.name === "onCleanup" ||
        s.path === "packages/ui/components/hover-intent.ts" &&
          /^(?:cancelOpen|cancelClose)$/.test(s.functionName(fn) ?? "");
    })
  );
}

function pairedListener(
  s: ViewSource,
  n: t.CallExpression | t.OptionalCallExpression,
  candidates: Iterable<t.Node>,
): boolean {
  const { callee, arguments: args } = n;
  return member(callee) &&
    [...candidates].some((other) =>
      call(other) && member(other.callee) && s.live(other) &&
      s.key(other.callee) === "removeEventListener" &&
      sameReference(s, callee.object, other.callee.object) &&
      args.length === other.arguments.length && args.every((arg, i) => {
        const key = s.staticKey(arg);
        return (key !== undefined && key === s.staticKey(other.arguments[i])) ||
          sameReference(s, arg, other.arguments[i]) ||
          arg.type === "BooleanLiteral" &&
            other.arguments[i].type === "BooleanLiteral" &&
            arg.value === (other.arguments[i] as t.BooleanLiteral).value;
      })
    );
}

export function nodeReceiver(s: ViewSource, n: t.Node): boolean {
  const type = s.typeOf(n);
  const isDOM = (t: t.TSType | undefined): boolean =>
    t?.type === "TSTypeReference" &&
      t.typeName.type === "Identifier" && domType.test(t.typeName.name) &&
      !s.importOrigin(t.typeName) ||
    t?.type === "TSUnionType" && t.types.some(isDOM);
  if (isDOM(type)) return true;
  if (/^(?:document|window|globalThis|self)(?:\.|$)/.test(s.global(n) ?? "")) {
    return true;
  }
  const ref = s.ref(n);
  if (ref?.node.type === "Identifier") {
    const binding = s.binding(ref.node.name, ref.node);
    if (binding && s.domRefs.has(binding.declaration)) return true;
  }
  if (ref?.keys.at(-1) === "currentTarget" || ref?.keys.at(-1) === "target") {
    return true;
  }
  return call(n) &&
    /^(?:getElementById|querySelector|closest|createElement|matchMedia)$/.test(
      s.ref(n.callee)?.keys.at(-1) ?? "",
    );
}

/** Popover's public close intent mirrors the native panel it actually mounts. */
export function nativePopoverClose(
  s: ViewSource,
  n: t.CallExpression | t.OptionalCallExpression,
): boolean {
  if (
    s.path !== "packages/ui/components/surface/Popover.tsx" ||
    !member(n.callee) || s.key(n.callee) !== "hidePopover" ||
    n.arguments.length ||
    !domPort(s, n.callee.object, "HTMLDivElement")
  ) return false;
  const target = n.callee.object;
  const dismiss = s.function(n),
    owner = dismiss && enclosingFunction(s, dismiss);
  if (!dismiss || !owner || s.functionName(owner) !== "Popover") return false;
  const body = [...nodes(owner)];
  const expression = s.parent.get(n),
    block = expression && s.parent.get(expression);
  return block?.type === "BlockStatement" &&
    s.parent.get(block)?.type === "TryStatement" &&
    block.body[0] === expression &&
    block.body[1]?.type === "ExpressionStatement" &&
    call(block.body[1].expression) &&
    s.localFunction(block.body[1].expression.callee) !== undefined &&
    body.some((node) => {
      if (
        node.type !== "JSXOpeningElement" ||
        node.name.type !== "JSXIdentifier" ||
        node.name.name !== "div"
      ) return false;
      const kind = s.attr(node, "popover");
      const mode = kind?.type === "JSXExpressionContainer"
        ? kind.expression
        : kind;
      const nativeMode = (value: t.Node) => {
        const name = s.staticKey(value);
        return name === "auto" || name === "manual";
      };
      if (
        !mode || !(nativeMode(mode) || mode.type === "ConditionalExpression" &&
            nativeMode(mode.consequent) && nativeMode(mode.alternate)) ||
        !s.attr(node, "onBeforeToggle") || !s.attr(node, "onToggle")
      ) return false;
      const refAttr = s.attr(node, "ref");
      const ref = refAttr?.type === "JSXExpressionContainer"
        ? refAttr.expression
        : undefined;
      return ref?.type === "ArrowFunctionExpression" &&
        [...nodes(ref.body)].some((entry) =>
          entry.type === "AssignmentExpression" && s.live(entry) &&
          entry.operator === "=" && sameReference(s, entry.left, target) &&
          !!ref.params[0] && sameReference(s, entry.right, ref.params[0])
        );
    });
}

export function listener(
  s: ViewSource,
  n: t.CallExpression | t.OptionalCallExpression,
): boolean {
  const ref = s.ref(n.callee);
  if (s.global(n.callee) === "addEventListener") return true;
  if (ref?.keys.at(-1) !== "addEventListener") return false;
  if (ref.node.type === "Identifier" && !s.binding(ref.node.name, ref.node)) {
    return /^(?:document|window|self|globalThis)$/.test(ref.node.name);
  }
  return member(n.callee)
    ? nodeReceiver(s, n.callee.object) ||
      s.staticKey(n.arguments[0]) !== undefined
    : nodeReceiver(s, ref.node);
}

export function layoutEffect(s: ViewSource, n: t.Node): string | undefined {
  const key = member(n)
    ? s.key(n)
    : n.type === "ObjectProperty" && s.parent.get(n)?.type === "ObjectPattern"
    ? s.patternProperty(n)
    : undefined;
  if (
    key && geometry.test(key) && !owns(layout, s, n, key) &&
    !terminalLayout(s, n, key) && !layoutPort(s, n, key)
  ) {
    // Avoid protocol/app fields with an ordinary size or client prefix. In a
    // feature view geometry-looking reads are report candidates even when the
    // ref was injected through an untyped parameter or an external library.
    return key;
  }
  if (!call(n) && n.type !== "NewExpression") return;
  const global = s.global(n.callee);
  const field = s.ref(n.callee)?.keys.at(-1) ?? "";
  const operation =
    global === "getComputedStyle" || (global && measure.test(global))
      ? global
      : rect.test(field)
      ? field
      : undefined;
  if (
    operation && !owns(layout, s, n, operation) &&
    !terminalLayout(s, n, operation) && !transcriptLayout(s, n, operation) &&
    !layoutPort(s, n, operation)
  ) return operation;
}

export function schedulerEffect(s: ViewSource, n: t.Node): string | undefined {
  if (!call(n) && n.type !== "NewExpression") return;
  const browser = s.global(n.callee);
  const event = call(n) && listener(s, n)
    ? s.staticKey(n.arguments[0]) ?? "computed"
    : undefined;
  const operation = event !== undefined
    ? `addEventListener:${event}`
    : browser && timer.test(browser.replace(/\.(?:call|apply|bind)$/, ""))
    ? browser.split(".")[0]
    : browser === "MutationObserver"
    ? browser
    : undefined;
  if (
    operation && !owns(lifetime, s, n, operation) &&
    !terminalSchedule(s, n, operation) && !terminalListener(s, n, operation) &&
    !transcriptSchedule(s, n, operation) && !nativeLifetime(s, n, operation)
  ) return operation;
}

const nativeModule =
  /^(?:@opencode\/|@otk\/(?:harness(?:[-/]|$)|store(?:[/@]|$))|packages\/(?:harness(?:-[^/]+)?|store)\/|core\/)/;
const typeNames = (s: ViewSource, n: t.Node): string[] => {
  const names = (type: t.TSType | undefined): string[] => {
    if (type?.type === "TSUnionType" || type?.type === "TSIntersectionType") {
      return type.types.flatMap(names);
    }
    if (type?.type !== "TSTypeReference") return [];
    const origin = s.importOrigin(type.typeName);
    if (!origin || !/^@otk\/(?:client|protocol)(?:$|\/)/.test(origin.module)) {
      return [];
    }
    return [origin.name];
  };
  return names(s.typeOf(n));
};

export function rawEvidence(s: ViewSource, n: t.Node): string | undefined {
  const spec =
    n.type === "ImportDeclaration" || n.type === "ExportNamedDeclaration" ||
      n.type === "ExportAllDeclaration"
      ? n.source?.value
      : n.type === "ImportExpression"
      ? s.staticKey(n.source)
      : n.type === "TSImportType"
      ? s.staticKey(n.argument)
      : call(n) && n.callee.type === "Import"
      ? s.staticKey(n.arguments[0])
      : undefined;
  if (spec) {
    const target = modulePath(s.path, spec);
    if (
      nativeModule.test(target) ||
      /^packages\/client\/(?!mod\.[cm]?ts$)/.test(target) ||
      /^@otk\/client\/(?:rpc|http|transport|connection|sidecars|index)(?:[./]|$)/
        .test(target)
    ) return spec;
  }
  if (call(n) || n.type === "NewExpression") {
    const browser = s.global(n.callee);
    if (
      browser &&
      /^(?:fetch|WebSocket|EventSource|XMLHttpRequest)(?:\.(?:call|apply|bind))?$/
        .test(browser)
    ) {
      if (
        browser === "fetch" && call(n) &&
        (highlighterAsset(s, n) || terminalAsset(s, n))
      ) return;
      return browser;
    }
    const ref = s.ref(n.callee);
    if (!ref) return;
    const name = ref.keys.at(-1);
    const rpc = ref.keys.includes("rpc") ||
      typeNames(s, ref.node).some((name) =>
        /^(?:Rpc|SidecarConnection|Connection)$/.test(name)
      );
    if (
      call(n) && rpc && name === "call" &&
      /^[a-z][\w-]+\.[a-z][\w.-]+$/i.test(s.staticKey(n.arguments[0]) ?? "")
    ) {
      return `transport call (${s.staticKey(n.arguments[0])})`;
    }
    if (rpc && (name === "subscribeFrames" || name === "onFrame")) {
      return `transport ${name}`;
    }
  }
  if (member(n)) {
    const key = s.key(n) ?? "";
    if (
      !/^(?:supervision|activity|work|inputs|delivered|permissions|status|retry|attention|errorState|unseenCount)$/
        .test(key)
    ) return;
    if (
      typeNames(s, n.object).some((type) =>
        /^(?:IndexMetadata|IndexEntry|MergedMetadata|SessionInfo)$/.test(type)
      )
    ) {
      return `native metadata.${key}`;
    }
    const parent = s.parent.get(n);
    if (key === "status" && parent?.type === "BinaryExpression") {
      const other = parent.left === n ? parent.right : parent.left;
      if (
        /^(?:busy|idle|retry)$/.test(s.staticKey(other) ?? "") &&
        !typeNames(s, n.object).includes("Activity")
      ) {
        return `native status (${s.staticKey(other)})`;
      }
    }
  }
}

function highlighterAsset(
  s: ViewSource,
  n: t.CallExpression | t.OptionalCallExpression,
): boolean {
  const fn = [...s.functions(n)].find((f) => s.functionName(f));
  const url = s.ref(n.arguments[0]);
  return s.path === "packages/ui/highlight/engine.ts" && !!fn &&
    s.functionName(fn) === "instantiateOniguruma" && url?.keys.length === 0 &&
    url.node.type === "ConditionalExpression" && call(url.node.consequent) &&
    url.node.consequent.callee.type === "MemberExpression" &&
    url.node.consequent.callee.object.type === "MetaProperty" &&
    url.node.consequent.callee.object.meta.name === "import" &&
    s.key(url.node.consequent.callee) === "resolve" &&
    s.staticKey(url.node.consequent.arguments[0]) === "shiki/onig.wasm" &&
    url.node.alternate.type === "NewExpression" &&
    s.global(url.node.alternate.callee) === "URL" &&
    s.staticKey(url.node.alternate.arguments[0]) === "shiki/onig.wasm";
}
