// SPDX-License-Identifier: LGPL-3.0-only
import {
  call,
  jsxKey,
  member,
  modulePath,
  ViewSource,
} from "./state-lint-source.ts";
import { nodes, property, type t } from "./syntax.ts";
import type { sharedSearchProof } from "./state-lint-search.ts";

const ui = "packages/ui/";
const renderer = `${ui}components/Disclosure.tsx`;
const popover = `${ui}components/surface/Popover.tsx`;
const footer = `${ui}components/prompt/footer/`;
const footerBinder = `${ui}components/prompt/footer-binding.ts`;
const composer = `${ui}components/Prompt.tsx`;
const legacy = /^(?:DisclosureToggle|DisclosureLabel)$/;
const glyphClass =
  /\botk-(?:disclosure-(?:icon|button|toggle|box)|tree-(?:toggle|box))\b/;
const boxText = /^\s*\[[+\-−]\]\s*$/;
const popupAttr = /^(?:popover|popovertarget(?:action)?|commandfor)$/i;
const expandedAttr = /^aria-?expanded$/i;
const controlsAttr = /^aria-?controls$/i;
const popupMethods = /^(?:show|hide|toggle)Popover$/;
const activation =
  /^on:?(?:click|keydown|keyup|pointerup|mousedown|pointerdown)$/i;
const boundProps =
  /^(?:expanded|open|defaultExpanded|defaultOpen|setExpanded|onExpandedChange|onOpenChange|onToggle|icon|keys)$/;
const buttonProps =
  /^(?:expanded|ariaExpanded|ariaControls|defaultExpanded|setExpanded|onExpandedChange|onToggle|popoverTarget|popoverTargetAction)$/;

type Field = { site: t.Node; value?: t.Node };
type Fields = Map<string, Field>;

function terminalProducer(source: ViewSource) {
  const fn = source.all.find((n) =>
    n.type === "FunctionDeclaration" &&
    source.functionName(n) === "bindComposerFooter"
  );
  if (!fn) return;
  const [returned, extra] = source.output(fn);
  const ref = source.ref(returned);
  if (extra || ref?.keys.length !== 0 || ref.node.type !== "ObjectExpression") {
    return;
  }
  const matches = ref.node.properties.filter((p) =>
    p.type !== "SpreadElement" &&
    (p.computed ? source.staticKey(p.key) : property(p.key)) === "terminal"
  );
  if (
    matches.length !== 1 ||
    ref.node.properties.some((p) => p.type === "SpreadElement")
  ) return;
  return matches[0];
}

function isDockTarget(
  source: ViewSource,
  n: t.Node | undefined,
  box: t.Node | undefined,
): boolean {
  if (
    n?.type !== "ConditionalExpression" || !call(n.test) || !box ||
    source.localFunction(n.test.callee) !== box ||
    !call(n.consequent) || n.consequent.arguments.length !== 1 ||
    property(n.alternate) !== "undefined"
  ) return false;
  const region = source.importOrigin(n.consequent.callee);
  const id = n.consequent.arguments[0];
  const session = call(id) && source.ref(id.callee);
  const boxDeclaration = source.parent.get(box);
  return region?.module === `${ui}features/terminal/Terminal.tsx` &&
    region.name === "terminalDockID" &&
    !!session && session.keys.join(".") === "sessionID" &&
    session.node.type === "Identifier" &&
    !!boxDeclaration &&
    source.origin(session.node)?.scope === source.function(boxDeclaration);
}

function isSessionTerminalPublication(
  source: ViewSource,
  n: t.Node | undefined,
  ctx: t.Node | undefined,
): boolean {
  if (!call(n) || n.arguments.length !== 2) return false;
  const selector = source.importOrigin(n.callee);
  if (
    selector?.module !== "@otk/client" || selector.name !== "sessionTerminals"
  ) {
    return false;
  }
  const [entitiesArg, key] = n.arguments;
  if (!call(entitiesArg) || entitiesArg.arguments.length) return false;
  const port = source.ref(entitiesArg.callee);
  if (
    port?.node.type !== "Identifier" ||
    source.origin(port.node)?.declaration !== ctx ||
    port.keys.join(".") !== "entities" ||
    !call(key)
  ) return false;
  const origin = source.importOrigin(key.callee);
  const [kind, sessionID] = key.arguments;
  const identity = call(sessionID) ? source.ref(sessionID.callee) : undefined;
  return origin?.module === "@otk/protocol" && origin.name === "entityKey" &&
    key.arguments.length === 2 && source.staticKey(kind) === "session" &&
    identity?.node.type === "Identifier" &&
    source.origin(identity.node)?.declaration === ctx &&
    identity.keys.join(".") === "sessionID" &&
    call(sessionID) && !sessionID.arguments.length;
}

function injectedTerminal(s: ViewSource, port: Fields): boolean {
  const view = s.files.get(`${footer}ComposerFooter.tsx`);
  const binding = s.files.get(footerBinder);
  const source = binding ?? view;
  const group = s.files.get(`${footer}ControlsGroup.tsx`);
  if (s.path !== `${footer}TerminalControl.tsx` || !source || !view || !group) {
    return false;
  }
  const prop = (file: ViewSource, n: t.Node | undefined, name: string) => {
    const ref = file.ref(n);
    if (ref?.keys.join(".") !== name || ref.node.type !== "Identifier") {
      return false;
    }
    const binding = file.origin(ref.node);
    return !!binding &&
      file.parent.get(binding.declaration) === binding.scope &&
      "params" in binding.scope && Array.isArray(binding.scope.params) &&
      (binding.scope.params as readonly t.Node[]).includes(binding.declaration);
  };
  const field = (file: ViewSource, n: t.JSXOpeningElement, name: string) => {
    const value = file.attr(n, name);
    return value?.type === "JSXExpressionContainer" ? value.expression : value;
  };
  const portRead = (name: string) => {
    const value = port.get(name)?.value;
    return value?.type === "ObjectMethod" ? s.output(value)[0] : value;
  };
  if (
    !prop(s, portRead("expanded"), "expanded") ||
    !prop(s, portRead("target"), "target") ||
    !prop(s, portRead("setExpanded"), "onToggle")
  ) return false;
  const producer = terminalProducer(source);
  if (
    producer?.type !== "ObjectProperty" ||
    producer.value.type !== "ConditionalExpression" ||
    producer.value.consequent.type !== "ObjectExpression"
  ) return false;
  const fields = producer.value.consequent.properties;
  const face = s.all.find((n): n is t.JSXOpeningElement =>
    n.type === "JSXOpeningElement" &&
    s.importOrigin(n.name)?.module === renderer
  );
  const present = fields.find((n) =>
    n.type === "ObjectMethod" && property(n.key) === "present"
  );
  const projected = present && source.output(present)[0];
  if (
    !face || !prop(s, field(s, face, "highlighted"), "present") ||
    !member(projected) || source.key(projected) !== "present" ||
    !call(projected.object)
  ) return false;
  const projection = source.localFunction(projected.object.callee);
  const published = projection && source.output(projection)[0];
  if (!call(published) || published.arguments.length !== 1) return false;
  const projectionOrigin = source.importOrigin(published.callee);
  const bind = source.function(producer);
  const ctx = bind && "params" in bind && Array.isArray(bind.params)
    ? bind.params[0] as t.Node | undefined
    : undefined;
  if (
    projectionOrigin?.module !== `${ui}components/prompt/terminal-state.ts` ||
    projectionOrigin.name !== "composerTerminalState" ||
    !isSessionTerminalPublication(source, published.arguments[0], ctx)
  ) return false;
  const expanded = fields.find((n) =>
    n.type === "ObjectMethod" && property(n.key) === "expanded"
  );
  const activate = fields.find((n) =>
    n.type === "ObjectProperty" && property(n.key) === "onToggle"
  );
  if (
    expanded?.type !== "ObjectMethod" || activate?.type !== "ObjectProperty" ||
    activate.value.type !== "ArrowFunctionExpression" ||
    activate.value.body.type !== "BlockStatement"
  ) return false;
  const expression = source.output(expanded)[0];
  if (
    expression?.type !== "BinaryExpression" || expression.operator !== "!==" ||
    source.staticKey(expression.right) !== "closed"
  ) return false;
  const mode = expression.left.type === "LogicalExpression" &&
      expression.left.operator === "??" &&
      source.staticKey(expression.left.right) === "closed"
    ? expression.left.left
    : undefined;
  if (!member(mode) || source.key(mode) !== "mode" || !call(mode.object)) {
    return false;
  }
  const box = source.localFunction(mode.object.callee);
  const target = fields.find((n) =>
    n.type === "ObjectMethod" && property(n.key) === "target"
  );
  if (!target || !isDockTarget(source, source.output(target)[0], box)) {
    return false;
  }
  const boxPort = box && source.output(box)[0];
  if (
    !call(boxPort) || !member(boxPort.callee) ||
    !prop(source, boxPort.callee, "terminalBox")
  ) return false;
  const [guard, invoke] = activate.value.body.body;
  if (
    guard?.type !== "IfStatement" || guard.test.type !== "UnaryExpression" ||
    guard.test.operator !== "!" ||
    !call(guard.test.argument) || guard.consequent.type !== "ReturnStatement" ||
    guard.alternate
  ) return false;
  const enabled = source.localFunction(guard.test.argument.callee);
  const availability = enabled && source.output(enabled)[0];
  if (
    availability?.type !== "LogicalExpression" ||
    availability.operator !== "&&" ||
    availability.left.type !== "UnaryExpression" ||
    availability.left.operator !== "!" ||
    !prop(source, availability.left.argument, "props.suspended") ||
    availability.right.type !== "UnaryExpression" ||
    availability.right.operator !== "!" ||
    availability.right.argument.type !== "UnaryExpression" ||
    availability.right.argument.operator !== "!" ||
    !call(availability.right.argument.argument) ||
    source.localFunction(availability.right.argument.argument.callee) !== box
  ) return false;
  const dispatched = invoke?.type === "ExpressionStatement" &&
      invoke.expression.type === "UnaryExpression" &&
      invoke.expression.operator === "void"
    ? invoke.expression.argument
    : undefined;
  const run = call(dispatched) && member(dispatched.callee) &&
      source.key(dispatched.callee) === "then"
    ? dispatched.callee.object
    : undefined;
  if (!call(run) || !member(run.callee) || source.key(run.callee) !== "run") {
    return false;
  }
  const control = source.ref(run.callee.object)?.node;
  if (
    !call(control) || !member(control.callee) ||
    !prop(source, control.callee, "commands.control") ||
    !control.arguments[0] ||
    source.staticKey(control.arguments[0]) !== "prompt.terminal"
  ) return false;
  // Verify the exact data hand-off through the group; the leaf cannot pick an independent state or callback.
  const consumer = view.all.filter((n): n is t.JSXOpeningElement =>
    n.type === "JSXOpeningElement" &&
    view.importOrigin(n.name)?.module === `${footer}ControlsGroup.tsx`
  );
  if (
    consumer.length !== 1 ||
    !prop(
      view,
      field(view, consumer[0], "terminal"),
      binding ? "terminal" : "binding.terminal",
    )
  ) return false;
  if (binding) {
    const coordinator = s.files.get(composer);
    if (!coordinator) return false;
    const footers = coordinator.all.filter((n): n is t.JSXOpeningElement =>
      n.type === "JSXOpeningElement" &&
      coordinator.importOrigin(n.name)?.module === `${footer}ComposerFooter.tsx`
    );
    if (footers.length !== 1) return false;
    const terminal = coordinator.ref(
      field(coordinator, footers[0], "terminal"),
    );
    if (terminal?.keys.join(".") !== "terminal" || !call(terminal.node)) {
      return false;
    }
    const origin = coordinator.importOrigin(terminal.node.callee);
    const owner = source.function(producer);
    if (
      origin?.module !== footerBinder || origin.name !== "bindComposerFooter" ||
      !owner || source.functionName(owner) !== origin.name
    ) return false;
  }
  const leaf = group.all.filter((n): n is t.JSXOpeningElement =>
    n.type === "JSXOpeningElement" &&
    group.importOrigin(n.name)?.module === s.path
  );
  if (leaf.length !== 1 || leaf[0].attributes.length !== 1) return false;
  const spread = leaf[0].attributes[0];
  if (spread.type !== "JSXSpreadAttribute" || !call(spread.argument)) {
    return false;
  }
  const render = group.function(leaf[0]);
  const parent = render && group.parent.get(render);
  const show = parent && group.parent.get(parent);
  return render?.type === "ArrowFunctionExpression" &&
    render.params[0]?.type === "Identifier" &&
    spread.argument.callee.type === "Identifier" &&
    render.params[0].name === spread.argument.callee.name &&
    show?.type === "JSXElement" &&
    group.importOrigin(show.openingElement.name)?.name === "Show" &&
    prop(group, field(group, show.openingElement, "when"), "terminal");
}

export function disclosures(
  s: ViewSource,
  emit: (node: t.Node, operation: string) => void,
  search: ReturnType<typeof sharedSearchProof>,
) {
  const from = (n: t.Node | undefined | null, module: string, name: string) => {
    const origin = s.importOrigin(n);
    return origin?.module === module && origin.name === name &&
      !origin.keys.length;
  };
  const typed = (n: t.Node, module: string, name: string) => {
    const type = s.typeOf(n);
    return !!type &&
      (type.type === "TSUnionType" ? type.types : [type]).some((part) =>
        part.type === "TSTypeReference" && from(part.typeName, module, name)
      );
  };
  const declaration = (n: t.Node | undefined): t.Node | undefined =>
    n?.type === "Identifier" || n?.type === "JSXIdentifier"
      ? s.binding(n.name, n)?.declaration ?? n
      : n;
  const named = (n: t.Node, path: string, name: string) =>
    s.path === path &&
    [...s.functions(n)].some((fn) => s.functionName(fn) === name);
  const refKey = (n: t.Node | undefined) => {
    const ref = s.ref(n);
    const base = declaration(ref?.node);
    return base?.start == null
      ? undefined
      : `${base.start}:${JSON.stringify(ref?.keys)}`;
  };
  const primitive = (n: t.Node | undefined) => {
    if (!call(n)) return;
    const origin = s.importOrigin(n.callee);
    return origin && !origin.keys.length &&
        /^(?:solid-js(?:\/store)?|@solidjs\/(?:signals|store))$/.test(
          origin.module,
        )
      ? origin.name
      : undefined;
  };
  const cell = (n: t.Node | undefined) => {
    const ref = s.ref(n);
    const kind = primitive(ref?.node);
    return ref && kind ? { ...ref, kind } : undefined;
  };
  const objectFields = (root: t.Node | undefined | null, depth = 0): Fields => {
    const fields: Fields = new Map();
    if (!root || depth > 8) return fields;
    const ref = s.ref(root);
    if (!ref) return fields;
    if (ref.keys.length) {
      let value: t.Node | undefined = ref.node;
      for (const key of ref.keys) {
        value = objectFields(value, depth + 1).get(key)?.value;
      }
      return objectFields(value, depth + 1);
    }
    const n = ref.node;
    if (n.type === "ObjectExpression") {
      for (const item of n.properties) {
        if (item.type === "SpreadElement") {
          for (const [key, field] of objectFields(item.argument, depth + 1)) {
            fields.set(key, field);
          }
        } else {
          const key = item.computed
            ? s.staticKey(item.key)
            : property(item.key);
          if (key !== undefined) {
            fields.set(key, {
              site: item,
              value: item.type === "ObjectMethod" ? item : item.value,
            });
          }
        }
      }
    } else if (call(n)) {
      const fn = s.localFunction(n.callee);
      for (const value of fn ? s.output(fn) : []) {
        for (const [key, field] of objectFields(value, depth + 1)) {
          fields.set(key, field);
        }
      }
    } else if (
      n.type === "ConditionalExpression" || n.type === "LogicalExpression"
    ) {
      const alternatives = n.type === "ConditionalExpression"
        ? [n.consequent, n.alternate]
        : [n.left, n.right];
      for (const alternative of alternatives) {
        for (const [key, field] of objectFields(alternative, depth + 1)) {
          fields.set(key, field);
        }
      }
    }
    return fields;
  };
  const openings = s.all.filter((n) => n.type === "JSXOpeningElement");
  const attributes = new Map<t.JSXOpeningElement, Fields>();
  for (const n of openings) {
    const fields: Fields = new Map();
    for (const attr of n.attributes) {
      if (attr.type === "JSXSpreadAttribute") {
        for (const [key, field] of objectFields(attr.argument)) {
          fields.set(key, { ...field, site: attr });
        }
      } else {
        fields.set(jsxKey(attr), {
          site: attr,
          value: attr.value?.type === "JSXExpressionContainer"
            ? attr.value.expression
            : attr.value ?? undefined,
        });
      }
    }
    attributes.set(n, fields);
  }
  const value = (n: t.JSXOpeningElement, key: string) =>
    attributes.get(n)?.get(key)?.value;
  const handler = (n: t.Node | undefined): t.Node | undefined => {
    if (n?.type === "ObjectMethod") return n;
    const ref = s.ref(n);
    if (ref?.node.type === "ObjectExpression" && ref.keys.length > 1) {
      let base: t.Node | undefined = ref.node;
      for (const key of ref.keys) base = objectFields(base).get(key)?.value;
      return handler(base);
    }
    return s.localFunction(
      ref?.node.type === "ArrayExpression" && !ref.keys.length
        ? ref.node.elements[0]
        : n,
    );
  };
  const paramOf = (fn: t.Node | undefined) =>
    fn && "params" in fn ? fn.params[0] : undefined;
  function* effects(
    fn: t.Node | undefined,
    visited = new Set<t.Node>(),
  ): Generator<t.Node> {
    if (!fn || visited.has(fn) || visited.size > 32) return;
    visited.add(fn);
    for (const n of nodes(fn)) {
      if (s.function(n) !== fn || !s.live(n)) continue;
      yield n;
      if (call(n)) yield* effects(handler(n.callee), visited);
    }
  }
  const stateFlow = (input: t.Node | undefined): t.Node[] => {
    const result = new Set<t.Node>();
    const visit = (root: t.Node | undefined, depth: number) => {
      if (!root || depth > 8 || result.has(root)) return;
      for (const n of s.flow(root)) {
        if (result.has(n)) continue;
        result.add(n);
        const ref = s.ref(n);
        if (ref?.keys.length && ref.node.type === "ObjectExpression") {
          let field: t.Node | undefined = ref.node;
          for (const key of ref.keys) {
            field = objectFields(field).get(key)?.value;
          }
          visit(field, depth + 1);
        }
        if (!call(n)) continue;
        const memo = cell(n.callee);
        if (memo?.kind === "createMemo" && call(memo.node)) {
          for (
            const out of s.output(handler(memo.node.arguments[0]) ?? memo.node)
          ) visit(out, depth + 1);
        }
      }
    };
    visit(input, 0);
    return [...result];
  };

  // The search field borrows the Popover instance's publication, not a bit
  // set by its onOpen/onClose events. Check the registration, not a type cast.
  const publishedPopover = new Set<t.Node>();
  const ownerRegistrations = new Map<
    t.Node,
    Map<t.JSXOpeningElement, t.Node[]>
  >();
  function recordRegistration(
    owner: t.JSXOpeningElement,
    signal: t.Node,
    site: t.Node,
  ) {
    publishedPopover.add(signal);
    const owners = ownerRegistrations.get(signal) ??
      new Map<t.JSXOpeningElement, t.Node[]>();
    const sites = owners.get(owner) ?? [];
    sites.push(site);
    owners.set(owner, sites);
    ownerRegistrations.set(signal, owners);
  }
  for (const n of openings) {
    if (!from(n.name, popover, "default") || !s.live(n)) continue;
    const control = value(n, "control");
    const setter = cell(control);
    if (control && setter?.kind === "createSignal" && setter.keys[0] === "1") {
      recordRegistration(n, setter.node, control);
    }
    const fn = handler(control);
    const param = paramOf(fn);
    for (const part of effects(fn)) {
      if (!call(part)) continue;
      const ref = s.ref(part.arguments[0]);
      const setter = cell(part.callee);
      if (
        setter?.kind === "createSignal" && setter.keys[0] === "1" &&
        !ref?.keys.length && declaration(ref?.node) === param
      ) recordRegistration(n, setter.node, part.callee);
    }
  }
  const comboboxPublication = (
    input: t.Node | undefined,
    depth = 0,
    owner?: t.JSXOpeningElement,
  ): boolean => {
    if (depth > 8) return false;
    const ref = s.ref(input);
    if (!ref || ref.keys.length) return false;
    const n = ref.node;
    if (call(n) && member(n.callee) && s.key(n.callee) === "expanded") {
      const receiver = s.ref(n.callee.object)?.node;
      const getter = call(receiver) ? cell(receiver.callee) : undefined;
      return !!getter && getter.keys[0] === "0" &&
        (owner
          ? exclusivePublication(getter.node, owner)
          : publishedPopover.has(getter.node));
    }
    if (call(n)) {
      const fn = handler(n.callee);
      const out = fn ? s.output(fn) : [];
      return out.length > 0 &&
        out.every((part) => comboboxPublication(part, depth + 1, owner));
    }
    if (
      n.type === "ConditionalExpression" &&
      [n.consequent, n.alternate].every((part) =>
        /^(?:true|false)$/.test(s.staticKey(part) ?? "")
      )
    ) return comboboxPublication(n.test, depth + 1, owner);
    return n.type === "LogicalExpression" && n.operator === "??" &&
      n.right.type === "BooleanLiteral" && !n.right.value &&
      comboboxPublication(n.left, depth + 1, owner);
  };

  function exclusivePublication(
    signal: t.Node,
    owner: t.JSXOpeningElement,
  ): boolean {
    const registrations = ownerRegistrations.get(signal);
    const sites = registrations?.get(owner);
    if (
      registrations?.size !== 1 || sites?.length !== 1 ||
      !call(signal) || signal.arguments.length
    ) return false;
    const site = s.ref(sites[0])?.node;
    return s.all.every((node) => {
      if (node.type !== "Identifier" || !s.live(node)) return true;
      const ref = cell(node);
      if (ref?.node !== signal || ref.keys[0] !== "1") return true;
      return node === sites[0] || node === site || declaration(node) === node;
    });
  }

  function enclosingPopover(node: t.Node): t.JSXOpeningElement | undefined {
    for (
      let parent = s.parent.get(node);
      parent;
      parent = s.parent.get(parent)
    ) {
      if (
        parent.type === "JSXElement" &&
        from(parent.openingElement.name, popover, "default")
      ) return parent.openingElement;
    }
  }

  const foldBinding = (input: t.Node | undefined, depth = 0): boolean => {
    if (depth > 8) return false;
    const ref = s.ref(input);
    if (!ref) return false;
    const n = ref.node;
    if (
      input && typed(input, "@otk/client", "DisclosureState") &&
      (n.type === "Identifier" || call(n) && !handler(n.callee))
    ) return true;
    if (
      n.type === "Identifier" && n.name === "undefined" && !ref.keys.length &&
      s.global(n) === "undefined"
    ) return true;
    if (!call(n) || ref.keys.length) return false;
    if (
      from(n.callee, renderer, "useDisclosure") || s.path === renderer &&
        s.functionName(handler(n.callee) ?? n) === "useDisclosure"
    ) return true;
    if (member(n.callee) && s.key(n.callee) === "bind") {
      const owner = n.callee.object;
      if (
        s.ref(owner)?.node.type === "Identifier" &&
        typed(owner, "@otk/client", "Disclosures")
      ) return true;
      if (
        stateFlow(owner).some((part) =>
          call(part) &&
          (from(part.callee, renderer, "useDisclosureOwner") ||
            from(part.callee, "@otk/client", "createDisclosures"))
        )
      ) return true;
    }
    if (member(n.callee) && s.key(n.callee) === "get") {
      // A topology map retains bindings, not boolean fold choices. Its value
      // type and the inserted value must both belong to the registry.
      const map = stateFlow(n.callee.object).find((part) =>
        part.type === "NewExpression" && s.global(part.callee) === "Map" &&
        part.typeParameters?.params[1]?.type === "TSTypeReference" &&
        from(
          part.typeParameters.params[1].typeName,
          "@otk/client",
          "DisclosureState",
        )
      );
      if (map) {
        const writes = s.all.filter((part) =>
          call(part) && member(part.callee) &&
          s.key(part.callee) === "set" &&
          s.ref(part.callee.object)?.node === map
        );
        if (
          writes.length &&
          writes.every((part) =>
            call(part) && foldBinding(part.arguments[1], depth + 1)
          )
        ) return true;
      }
    }
    const fn = handler(n.callee);
    const outputs = fn ? s.output(fn) : [];
    return outputs.length > 0 &&
      outputs.every((out) => foldBinding(out, depth + 1));
  };

  const browserPanel = s.path === popover
    ? openings.find((n) =>
      named(n, popover, "Popover") && n.name.type === "JSXIdentifier" &&
      n.name.name === "div" &&
      attributes.get(n)?.has("popover") &&
      attributes.get(n)?.has("onBeforeToggle") &&
      attributes.get(n)?.has("onToggle")
    )
    : undefined;
  const panelRef = browserPanel &&
    [...effects(handler(value(browserPanel, "ref")))].find((n) =>
      n.type === "AssignmentExpression"
    );
  const panelKey = panelRef && refKey(panelRef.left);
  const popupSettlement = new Set<t.Node>();
  if (browserPanel && panelKey) {
    for (const n of effects(handler(value(browserPanel, "onToggle")))) {
      if (!call(n)) continue;
      const setter = cell(n.callee);
      if (
        setter?.kind === "createSignal" && setter.keys[0] === "1" &&
        stateFlow(n.arguments[0]).some((part) =>
          call(part) && member(part.callee) &&
          s.key(part.callee) === "matches" &&
          refKey(part.callee.object) === panelKey &&
          s.staticKey(part.arguments[0]) === ":popover-open"
        )
      ) popupSettlement.add(setter.node);
    }
  }
  const surfacePort = (mode: string | undefined, input: t.Node | undefined) => {
    const port = objectFields(input);
    const expanded = port.get("expanded")?.value;
    const intent = port.get("setExpanded")?.value;
    const publication = stateFlow(
      expanded?.type === "ObjectMethod" ? s.output(expanded)[0] : expanded,
    );
    const calls = [...effects(handler(intent))].filter(call);
    if (!port.has("target") || !expanded) return false;
    // The port may expose the adapter's own native settlement or read a
    // model, but cannot introduce a separately writable expansion choice.
    const mirror = publication.some((n) => {
      const ref = cell(call(n) ? n.callee : n);
      return ref &&
        /^(?:createSignal|createStore|createMutable)$/.test(ref.kind) &&
        !(mode === "popup" && popupSettlement.has(ref.node));
    });
    if (mirror) return false;
    if (mode === "popup") {
      return s.path === popover && publication.some((n) =>
        call(n) && popupSettlement.has(cell(n.callee)?.node ?? n)
      ) &&
        calls.some((n) =>
          ["show", "dismiss"].includes(
            s.functionName(handler(n.callee) ?? n) ?? "",
          )
        );
    }
    if (mode === "terminal" && s.path === `${footer}TerminalControl.tsx`) {
      return !mirror && injectedTerminal(s, port);
    }
    if (!calls.length) return false;
    const terminal = (n: t.Node) => typed(n, "@otk/client", "TerminalBox");
    const terminalModes = mode === "terminal"
      ? publication.filter((n) =>
        member(n) && s.key(n) === "mode" && terminal(n.object)
      )
      : [];
    if (terminalModes.length) {
      return calls.some((n) =>
        member(n.callee) && terminal(n.callee.object) &&
        /^(?:expand|collapse|setVisible|toggle)$/.test(s.key(n.callee) ?? "") &&
        terminalModes.every((read) =>
          member(read) && member(n.callee) &&
          refKey(read.object) === refKey(n.callee.object)
        )
      );
    }
    if (
      mode === "pane" && named(expanded, `${ui}shell/Shell.tsx`, "panePort")
    ) {
      return publication.some((n) => member(n) && s.key(n) === "shellLayout") &&
        publication.some((n) =>
          member(n) && /^(?:left|right)Collapsed$/.test(s.key(n) ?? "")
        ) &&
        calls.some((n) =>
          member(n.callee) && s.key(n.callee) === "run" &&
          n.arguments[0]?.type === "TemplateLiteral" &&
          n.arguments[0].quasis.map((q) => q.value.raw).join("*") ===
            "layout.*.toggle"
        );
    }
    return false;
  };

  const visibility = new Set<string>();
  const stateKey = (n: t.Node) => {
    const target = call(n) ? n.callee : n;
    const ref = cell(target);
    if (
      ref?.kind === "createSignal" && ref.keys.length === 1 &&
      ref.keys[0] === "0"
    ) return `${ref.node.start}:signal`;
    if (
      ref && /^(?:createStore|createMutable)$/.test(ref.kind) &&
      ref.keys[0] !== "1"
    ) return refKey(target);
    if (n.type === "Identifier") {
      const binding = s.binding(n.name, n);
      if (binding?.mutable && binding.value?.type === "BooleanLiteral") {
        return refKey(n);
      }
    }
  };
  const reads = (n: t.Node | undefined) =>
    stateFlow(n).flatMap((part) => stateKey(part) ?? []);
  const visible = (n: t.Node | undefined) => {
    for (const key of reads(n)) visibility.add(key);
  };
  const hasJSX = (n: t.Node) =>
    [...nodes(n)].some((part) =>
      part.type === "JSXElement" || part.type === "JSXFragment"
    );
  for (const n of openings) {
    for (const key of ["hidden", "inert", "aria-hidden"]) {
      visible(value(n, key));
    }
    if (
      from(n.name, "solid-js", "Show") || from(n.name, "solid-js", "Match") ||
      n.name.type === "JSXIdentifier" && /^(?:Show|Match)$/.test(n.name.name) &&
        !s.binding(n.name.name, n.name)
    ) visible(value(n, "when"));
  }
  for (const n of s.all) {
    if (n.type !== "JSXExpressionContainer") continue;
    const parent = s.parent.get(n);
    if (parent?.type !== "JSXElement" && parent?.type !== "JSXFragment") {
      continue;
    }
    for (const part of stateFlow(n.expression)) {
      if (
        part.type === "LogicalExpression" && part.operator === "&&" &&
        hasJSX(part.right)
      ) visible(part.left);
      if (
        part.type === "ConditionalExpression" &&
        (hasJSX(part.consequent) || hasJSX(part.alternate))
      ) visible(part.test);
    }
  }

  const toggleWrites = new Map<
    string,
    { values: Set<boolean>; attrs: Set<t.Node> }
  >();
  const cleanupWrite = (n: t.Node) => {
    const scope = s.function(n);
    for (
      let child = n, p = s.parent.get(n);
      p && p !== scope;
      child = p, p = s.parent.get(p)
    ) {
      if (p.type === "TryStatement" && p.finalizer === child) return true;
    }
    return false;
  };
  const checkActivation = (field: Field) => {
    for (const n of effects(handler(field.value))) {
      let key: string | undefined;
      let next: t.Node | undefined;
      if (call(n)) {
        const ref = cell(n.callee);
        if (ref?.keys[0] !== "1") continue;
        if (ref.kind === "createSignal") {
          key = `${ref.node.start}:signal`;
          next = n.arguments[0];
        } else if (ref.kind === "createStore" && n.arguments.length >= 2) {
          const fields = n.arguments.slice(0, -1).map((part) =>
            s.staticKey(part)
          );
          if (fields.every((part) => part !== undefined)) {
            key = `${ref.node.start}:${JSON.stringify(["0", ...fields])}`;
          }
          next = n.arguments.at(-1);
        }
      } else if (n.type === "AssignmentExpression") {
        key = stateKey(n.left);
        next = n.right;
      }
      if (!key || !visibility.has(key) || !next) continue;
      const updater = handler(next);
      const param = paramOf(updater);
      const expressions = updater ? s.output(updater) : [next];
      for (const expression of expressions.flatMap(stateFlow)) {
        if (
          expression.type === "UnaryExpression" &&
          expression.operator === "!" &&
          (reads(expression.argument).includes(key) ||
            param && declaration(s.ref(expression.argument)?.node) === param)
        ) {
          emit(field.site, "local reversible write controls region visibility");
        } else if (expression.type === "BooleanLiteral" && !cleanupWrite(n)) {
          // An operation's finally reset is settlement, not a second user
          // choice. E.g. sending a form can temporarily replace its fields.
          const entry = toggleWrites.get(key) ??
            { values: new Set(), attrs: new Set() };
          entry.values.add(expression.value);
          entry.attrs.add(field.site);
          toggleWrites.set(key, entry);
        }
      }
    }
  };

  const generic = (n: t.Node) => {
    const origin = s.importOrigin(n);
    return origin?.module === `${ui}components/ActionButton.tsx` ||
      origin?.module === `${ui}components/PromptActionButton.tsx` ||
      from(n, "@otk/ui", "ActionButton");
  };
  // Only substitute props that a called local component actually forwards
  // into an activation or a generic button. Prop names alone are not events.
  const forwarded = (tag: t.Node, fields: Fields, depth = 0): boolean => {
    const fn = handler(tag);
    const param = paramOf(fn);
    if (!fn || !param || depth > 4) return false;
    const fieldName = (n: t.Node | undefined) => {
      const ref = s.ref(n);
      return ref?.keys.length === 1 && declaration(ref.node) === param
        ? ref.keys[0]
        : undefined;
    };
    let genericButton = false;
    for (const n of nodes(fn)) {
      if (n.type !== "JSXOpeningElement" || !s.live(n)) continue;
      for (const attr of n.attributes) {
        if (attr.type === "JSXSpreadAttribute") {
          const ref = s.ref(attr.argument);
          if (ref?.keys.length === 0 && declaration(ref.node) === param) {
            genericButton = generic(n.name) ||
              forwarded(n.name, fields, depth + 1) || genericButton;
            for (const [key, field] of fields) {
              if (activation.test(key)) checkActivation(field);
            }
          }
          continue;
        }
        const expr = value(n, jsxKey(attr));
        if (!activation.test(jsxKey(attr))) continue;
        const keys = [
          fieldName(expr),
          ...[...effects(handler(expr))].flatMap((part) =>
            call(part) ? fieldName(part.callee) : []
          ),
        ];
        for (const key of keys) {
          const source = key && fields.get(key);
          if (source) checkActivation(source);
        }
      }
    }
    return genericButton;
  };
  const matchesTarget = (a: t.Node | undefined, b: t.Node | undefined) =>
    a && b &&
    (s.staticKey(a) !== undefined
      ? s.staticKey(a) === s.staticKey(b)
      : refKey(a) === refKey(b));
  function listbox(region: t.JSXOpeningElement): boolean {
    return s.staticKey(value(region, "role") ?? region) === "listbox" ||
      from(region.name, `${ui}components/VirtualList.tsx`, "default") &&
        s.staticKey(value(region, "listRole") ?? region) === "listbox";
  }
  function sharedRelationship(
    input: t.JSXOpeningElement,
    controls: t.Node,
    expanded: t.Node,
  ): boolean {
    const owner = enclosingPopover(input);
    if (
      !owner || !comboboxPublication(expanded, 0, owner) ||
      owner.attributes.some((attr) => attr.type === "JSXSpreadAttribute") ||
      owner.attributes.filter((attr) =>
          attr.type === "JSXAttribute" && jsxKey(attr) === "control"
        ).length !== 1
    ) return false;
    const children = openings.filter((region) =>
      s.live(region) &&
      enclosingPopover(region) === owner &&
      matchesTarget(controls, value(region, "id"))
    );
    if (children.length !== 1) return false;
    const [target] = children;
    const virtual = from(
      target.name,
      `${ui}components/VirtualList.tsx`,
      "default",
    );
    return (virtual
      ? s.staticKey(value(target, "listRole") ?? target) === "listbox"
      : target.name.type === "JSXIdentifier" &&
        /^[a-z]/.test(target.name.name) &&
        s.staticKey(value(target, "role") ?? target) === "listbox") &&
      !target.attributes.some((attr) => attr.type === "JSXSpreadAttribute") &&
      target.attributes.filter((attr) =>
          attr.type === "JSXAttribute" && jsxKey(attr) === "id"
        ).length === 1 &&
      target.attributes.filter((attr) =>
          attr.type === "JSXAttribute" &&
          jsxKey(attr) === (virtual ? "listRole" : "role")
        ).length === 1;
  }
  for (const [n, fields] of attributes) {
    search.checkedPort(
      s,
      n,
      (controls, expanded) => sharedRelationship(n, controls, expanded),
    );
    const tag = n.name.type === "JSXIdentifier" ? n.name.name : "";
    const origin = s.importOrigin(n.name);
    const component = origin?.module === renderer && !origin.keys.length
      ? origin.name
      : s.path === renderer
      ? s.functionName(handler(n.name) ?? n)
      : undefined;
    const raw = tag === "details" || tag === "summary" ||
      legacy.test(origin?.name ?? "") ||
      from(n.name, "@solidjs/web", "Dynamic") &&
        /^(?:details|summary)$/.test(
          s.staticKey(value(n, "component") ?? n) ?? "",
        ) ||
      origin?.module.endsWith("/DisclosureToggle.tsx");
    if (raw) emit(n, tag || "legacy disclosure component");
    const nativeTrigger = tag === "button" &&
      named(n, renderer, "DisclosureButton");
    const role = s.staticKey(fields.get("role")?.value ?? n);
    const combobox = tag === "input" && role === "combobox" &&
      comboboxPublication(value(n, "aria-expanded")) &&
      openings.some((region) =>
        matchesTarget(value(n, "aria-controls"), value(region, "id")) &&
        listbox(region)
      );
    const nonfold = (role === "tab" || role === "scrollbar") &&
      !fields.has("aria-expanded");
    const genericButton = generic(n.name) || forwarded(n.name, fields);
    const shared = component === "BoundDisclosure" ||
      component === "SurfaceDisclosure" || component === "default";
    for (const [attribute, field] of fields) {
      const key = attribute.replace(/^(?:attr|prop|bool):/, "");
      if (
        expandedAttr.test(key) && !nativeTrigger && !combobox ||
        controlsAttr.test(key) && !nativeTrigger && !combobox && !nonfold ||
        popupAttr.test(key) && !(nativeTrigger && key === "popovertarget") &&
          !(n === browserPanel && key === "popover") ||
        shared && boundProps.test(key) || genericButton && buttonProps.test(key)
      ) {
        if (
          (expandedAttr.test(key) || controlsAttr.test(key)) &&
          search.rendered(s, n)
        ) {
          search.defer(s, field.site, key);
        } else emit(field.site, key);
      }
      if (key === "class" || key === "classList") {
        if (
          !nativeTrigger &&
          !(tag === "span" && named(n, renderer, "DisclosureIcon")) &&
          stateFlow(field.value).some((part) =>
            glyphClass.test(s.staticKey(part) ?? "") ||
            part.type === "ObjectProperty" &&
              glyphClass.test(s.patternProperty(part) ?? "")
          )
        ) emit(field.site, "disclosure box class");
      }
      if (activation.test(key)) checkActivation(field);
      if (
        from(n.name, popover, "default") &&
        (key === "onOpen" || key === "onClose")
      ) {
        checkActivation(field);
      }
    }
    if (component === "BoundDisclosure" && !foldBinding(value(n, "binding"))) {
      emit(fields.get("binding")?.site ?? n, "unowned fold binding");
    }
    if (
      component === "SurfaceDisclosure" &&
      !surfacePort(s.staticKey(value(n, "mode") ?? n), value(n, "port"))
    ) emit(fields.get("port")?.site ?? n, "unowned surface port");
  }
  // Relate DOM writes to the same receiver's semantic role, not its variable name.
  const domRoles = new Map<string, string>();
  for (const n of s.all) {
    if (
      !call(n) || !member(n.callee) || s.key(n.callee) !== "setAttribute" ||
      !s.live(n) || s.staticKey(n.arguments[0]) !== "role"
    ) continue;
    const target = refKey(n.callee.object), role = s.staticKey(n.arguments[1]);
    if (target && role) domRoles.set(target, role);
  }
  const domAttr = (n: t.Node, key: string | undefined, target?: string) => {
    if (
      key && (expandedAttr.test(key) || popupAttr.test(key) ||
        controlsAttr.test(key) &&
          !/^(?:scrollbar|tab)$/.test(domRoles.get(target ?? "") ?? ""))
    ) emit(n, key);
  };
  for (const n of s.all) {
    const parent = s.parent.get(n);
    if (
      n.type === "JSXText" && boxText.test(n.value) ||
      n.type === "JSXExpressionContainer" &&
        (parent?.type === "JSXElement" || parent?.type === "JSXFragment") &&
        stateFlow(n.expression).some((part) =>
          boxText.test(s.staticKey(part) ?? "")
        )
    ) emit(n, "custom [+]/[-] glyph");
    if (n.type === "AssignmentExpression" && member(n.left)) {
      domAttr(n, s.key(n.left), refKey(n.left.object));
    }
    if (
      n.type === "UnaryExpression" && n.operator === "delete" &&
      member(n.argument)
    ) domAttr(n, s.key(n.argument), refKey(n.argument.object));
    if (call(n)) {
      const ref = s.ref(n.callee);
      const key = ref?.keys.at(-1);
      if (key && popupMethods.test(key)) {
        const owned = member(n.callee) && panelKey &&
          refKey(n.callee.object) === panelKey &&
          named(n, popover, "Popover") &&
          (key === "hidePopover" && named(n, popover, "dismiss") ||
            key === "showPopover" && named(n, popover, "show") ||
            key === "hidePopover" &&
              [...s.functions(n)].some((fn) =>
                fn.type === "ObjectMethod" ||
                s.parent.get(fn)?.type === "ObjectProperty" &&
                  property((s.parent.get(fn) as t.ObjectProperty).key) ===
                    "close"
              ));
        if (!owned) emit(n, key);
      }
      if (key && /^(?:set|remove|toggle)Attribute(?:NS)?$/.test(key)) {
        domAttr(
          n,
          s.staticKey(n.arguments[key.endsWith("NS") ? 1 : 0] ?? n),
          member(n.callee) ? refKey(n.callee.object) : undefined,
        );
      }
      if (s.global(n.callee) === "Object.assign") {
        for (const arg of n.arguments.slice(1)) {
          for (const name of objectFields(arg).keys()) {
            domAttr(n, name, refKey(n.arguments[0]));
          }
        }
      }
      if (
        s.global(n.callee) === "document.createElement" &&
        /^(?:details|summary)$/i.test(s.staticKey(n.arguments[0] ?? n) ?? "")
      ) emit(n, "native details/summary");
    }
    if (
      n.type === "ImportDeclaration" || n.type === "ExportNamedDeclaration" ||
      n.type === "ExportAllDeclaration"
    ) {
      if (
        n.source &&
          /\/DisclosureToggle\.[cm]?[jt]sx?$/.test(
            modulePath(s.path, n.source.value),
          ) ||
        n.type === "ExportNamedDeclaration" &&
          (n.specifiers.some((spec) =>
            legacy.test(property(spec.exported) ?? "")
          ) ||
            n.declaration?.type === "FunctionDeclaration" &&
              legacy.test(n.declaration.id?.name ?? "") ||
            n.declaration?.type === "VariableDeclaration" &&
              n.declaration.declarations.some((item) =>
                legacy.test(property(item.id) ?? "")
              ))
      ) emit(n, "retired disclosure export");
    }
  }
  for (const { values, attrs } of toggleWrites.values()) {
    if (values.size === 2) {
      for (const attr of attrs) {
        emit(attr, "local reversible write controls region visibility");
      }
    }
  }
}
