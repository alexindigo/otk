// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, type ViewSource } from "./state-lint-source.ts";
import { literal, nodes, type t } from "./syntax.ts";

const root = "packages/ui/components/";
const component = (s: ViewSource, node: t.JSXOpeningElement, path: string) => {
  const origin = s.importOrigin(node.name);
  return origin?.module === `${root}${path}.tsx` && origin.name === "default";
};
const imports = (s: ViewSource, n: t.Node, module: string, name: string) => {
  const origin = s.importOrigin(n);
  return origin?.module === module && origin.name === name &&
    !origin.keys.length;
};

/** Follow only a direct accessor result, never a condition or a fallback. */
function read(s: ViewSource, n: t.Node | undefined, seen = new Set<t.Node>()): {
  node: t.Node;
  keys: string[];
} | undefined {
  const ref = s.ref(n);
  if (!ref || seen.has(ref.node)) return;
  seen.add(ref.node);
  if (call(ref.node) && !ref.node.arguments.length) {
    const fn = s.localFunction(ref.node.callee);
    const values = fn ? s.output(fn) : [];
    if (values.length === 1) {
      const result = read(s, values[0], seen);
      if (result) {
        return { node: result.node, keys: [...result.keys, ...ref.keys] };
      }
    }
  }
  return ref;
}

function propRead(
  s: ViewSource,
  n: t.Node | undefined,
  owner: t.Node,
  key: string,
) {
  const ref = s.ref(n);
  let kind = s.function(owner);
  while (kind) {
    const parent = s.parent.get(kind);
    const enclosing = parent && s.function(parent);
    if (!enclosing) break;
    kind = enclosing;
  }
  return ref?.node.type === "Identifier" && ref.keys.join(".") === key &&
    kind && "params" in kind &&
    s.origin(ref.node)?.declaration === kind.params[0];
}

/** Session sinks extend S19 independently of its task-navigation checks. */
export function sessionOwnerVerdicts(
  s: ViewSource,
  emit: (node: t.Node, operation: string) => void,
) {
  if (
    !["Prompt.tsx", "SessionView.tsx", "SessionError.tsx"].some((file) =>
      s.path === root + file
    )
  ) return;
  const jsx = (n: t.Node, name: string) =>
    n.type === "JSXOpeningElement" ? s.jsxValue(n, name) : undefined;
  const delivery = (n: t.Node | undefined, field: string, owner: t.Node) => {
    const ref = read(s, n);
    if (!call(ref?.node) || ref.keys.join(".") !== `delivery.${field}`) return;
    const state = s.ref(ref.node.callee)?.node;
    if (!call(state) || !imports(s, state.callee, "solid-js", "createMemo")) {
      return;
    }
    const binding = s.ref(state.arguments[0])?.node;
    if (
      !call(binding) ||
      !imports(
        s,
        binding.callee,
        "packages/ui/state/primary-action.ts",
        "bindPrimaryAction",
      )
    ) return;
    const action = s.ref(binding.arguments[0])?.node;
    if (
      !call(action) ||
      !imports(s, action.callee, "@otk/client", "createComposerAction")
    ) return;
    const config = s.ref(action.arguments[0])?.node;
    if (config?.type !== "ObjectExpression") return;
    const ports = config.properties.filter((p) =>
      p.type === "ObjectProperty" && s.patternProperty(p) === "delivery"
    );
    if (
      ports.length !== 1 ||
      config.properties.some((p) => p.type === "SpreadElement")
    ) return;
    const port = ports[0];
    return port?.type === "ObjectProperty" &&
        propRead(s, port.value, owner, "deliveryVerdict")
      ? ref.node.callee
      : undefined;
  };
  const placement = (n: t.Node | undefined, field: string, owner: t.Node) => {
    const ref = read(s, n);
    return call(ref?.node) && ref.keys.join(".") === field &&
      !ref.node.arguments.length &&
      propRead(s, ref.node.callee, owner, "presentation.failures");
  };

  for (const n of s.all) {
    if (!s.live(n)) continue;
    if (s.path.endsWith("/Prompt.tsx")) {
      if (
        n.type === "JSXElement" &&
        literal(jsx(n.openingElement, "class")) === "otk-prompt-steer-slot"
      ) {
        const controls = [...nodes(n)].filter((
          part,
        ): part is t.JSXOpeningElement =>
          part.type === "JSXOpeningElement" &&
          component(s, part, "ActionButton")
        );
        const [button] = controls;
        const body = button && s.parent.get(button);
        const parent = body && s.parent.get(body);
        const show = parent?.type === "JSXElement"
          ? parent.openingElement
          : undefined;
        const visible = show && imports(s, show.name, "solid-js", "Show") &&
          delivery(jsx(show, "when"), "steer.visible", n);
        const owner = (node: t.Node | undefined, field: string) => {
          const binding = delivery(node, field, n);
          return !!visible && !!binding &&
            s.ref(visible)?.node === s.ref(binding)?.node;
        };
        const config = button && s.ref(jsx(button, "action"))?.node;
        const fields = config?.type === "ObjectExpression" &&
            !config.properties.some((p) => p.type === "SpreadElement")
          ? config.properties.filter((p) =>
            p.type === "ObjectProperty" &&
            s.patternProperty(p) === "availability"
          )
          : [];
        const field = fields.length === 1 ? fields[0] : undefined;
        const access = field?.type === "ObjectProperty" &&
          s.localFunction(field.value);
        const availability = access ? s.output(access) : [];
        if (
          controls.length !== 1 || !visible || availability.length !== 1 ||
          !owner(availability[0], "steer") ||
          body?.type !== "JSXElement" || !body.children.some((child) =>
            owner(child, "steer.label")
          ) || !owner(button && jsx(button, "tooltip"), "steer.tooltip")
        ) {
          emit(
            n,
            "Steer must bind one delivery publication for visibility, availability and copy",
          );
        }
      }
      if (
        call(n) && member(n.callee) && s.key(n.callee) === "verdict" &&
        literal(n.arguments[0]) === "steer"
      ) {
        emit(n, "Steer must not recheck its offer in the view");
      }
    } else {
      if (call(n)) {
        const origin = s.importOrigin(n.callee);
        if (
          origin?.module === "@otk/client" &&
            /^(?:sessionComposerFeedback|sessionFailure|placeFailure)$/.test(
              origin.name,
            ) ||
          member(n.callee) && s.key(n.callee) === "ownsFailure"
        ) {
          emit(n, "The view must not classify diagnostic provenance");
        }
      }
      if (
        n.type !== "JSXOpeningElement" || !s.path.endsWith("/SessionView.tsx")
      ) continue;
      if (
        component(s, n, "SessionError") &&
        !placement(jsx(n, "record"), "sessionRecord", n)
      ) {
        emit(n, "The session error binds its placed record");
      }
      if (component(s, n, "PaneState")) {
        const feedback = jsx(n, "feedback");
        if (!feedback) continue;
        const publisher = s.function(n);
        const show = publisher && s.parent.get(publisher);
        const parent = show?.type === "JSXExpressionContainer" &&
          s.parent.get(show);
        const guard = parent && parent.type === "JSXElement" &&
            imports(s, parent.openingElement.name, "solid-js", "Show")
          ? jsx(parent.openingElement, "when")
          : undefined;
        const readout = s.ref(feedback)?.node;
        const callbackRead = call(readout) && !readout.arguments.length &&
          readout.callee.type === "Identifier" && publisher &&
          "params" in publisher &&
          s.origin(readout.callee)?.declaration === publisher.params[0];
        if (
          !callbackRead || !parent ||
          !["emptyPage", "earlierPage"].some((field) =>
            placement(guard, field, parent)
          )
        ) {
          emit(n, "The page retry readout binds its placed availability");
        }
      }
      if (component(s, n, "Prompt")) {
        const accessor = s.localFunction(jsx(n, "progress"));
        const values = accessor ? s.output(accessor) : [];
        if (
          values.length !== 1 || !placement(values[0], "composerProgress", n)
        ) {
          emit(n, "Composer progress binds its placed status");
        }
      }
    }
  }
}
