// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, modulePath, ViewSource } from "./state-lint-source.ts";
import {
  terminalAsset,
  terminalLayout,
  terminalListener,
  terminalSchedule,
} from "./state-lint-terminal.ts";
import { type t } from "./syntax.ts";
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
    "copyText|bindSourceSelectionCopy",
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
    !terminalLayout(s, n, key)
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
    !terminalLayout(s, n, operation) && !transcriptLayout(s, n, operation)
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
    !transcriptSchedule(s, n, operation)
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
