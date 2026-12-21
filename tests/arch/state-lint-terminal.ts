// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, ViewSource } from "./state-lint-source.ts";
import { nodes, type t } from "./syntax.ts";

const terminal = "packages/ui/terminal/";
const platform = terminal + "ghostty/platform.ts";
const effects = terminal + "effects.ts";
const runtime = terminal + "ghostty/runtime.ts";
const named = (s: ViewSource, n: t.Node, name: string) => {
  const fn = s.function(n);
  return fn?.type === "FunctionDeclaration" && fn.id?.name === name
    ? fn
    : undefined;
};
const bound = (
  s: ViewSource,
  use: t.Node | null | undefined,
  id: t.Node | undefined,
) =>
  use?.type === "Identifier" && id?.type === "Identifier" &&
  s.binding(use.name, use)?.declaration === id;
const directReturn = (fn: t.FunctionDeclaration) => {
  const last = fn.body?.body.at(-1);
  return last?.type === "ReturnStatement" ? last.argument : undefined;
};
const childCall = (n: t.Node) =>
  n.type === "ExpressionStatement" && call(n.expression)
    ? n.expression
    : undefined;

// Ghostty's layout port owns native resize, typography and position inputs for canvas cells; accept the shipped projections, reject altered sources/sinks in state-lint-terminal_test.ts.
export function terminalLayout(
  s: ViewSource,
  n: t.Node,
  operation: string,
): boolean {
  if (s.path !== platform || !s.live(n)) return false;
  if (operation === "ResizeObserver" && n.type === "NewExpression") {
    const fn = named(s, n, "observeTerminalLayout"), decl = s.parent.get(n);
    if (
      !fn || decl?.type !== "VariableDeclarator" || decl.init !== n ||
      fn.body?.body.length !== 4 || n.arguments.length !== 1 ||
      !bound(s, n.arguments[0], fn.params[2])
    ) return false;
    const method = (candidate: t.Node | undefined, key: string) =>
      call(candidate) && member(candidate.callee) &&
      s.key(candidate.callee) === key &&
      bound(s, candidate.callee.object, decl.id);
    const release = directReturn(fn);
    return [1, 2].every((index) => {
      const observe = childCall(fn.body!.body[index]);
      return method(observe, "observe") && observe!.arguments.length === 1 &&
        bound(s, observe!.arguments[0], fn.params[index - 1]);
    }) && release?.type === "ArrowFunctionExpression" &&
      method(release.body, "disconnect") &&
      call(release.body) && release.body.arguments.length === 0;
  }
  if (operation === "getComputedStyle" && call(n)) {
    const fn = named(s, n, "terminalTypography"), decl = s.parent.get(n);
    const result = fn && directReturn(fn);
    if (
      !fn || !bound(s, n.arguments[0], fn.params[0]) ||
      n.arguments.length !== 1 ||
      decl?.type !== "VariableDeclarator" || decl.init !== n ||
      fn.body?.body.length !== 2 || result?.type !== "ObjectExpression" ||
      result.properties.length !== 3
    ) return false;
    return ["fontSize", "lineHeight"].every((key) =>
      result.properties.some((p) => {
        if (
          p.type !== "ObjectProperty" || s.patternProperty(p) !== key ||
          p.value.type !== "LogicalExpression"
        ) return false;
        const parse = p.value.left;
        const value = call(parse) && parse.arguments[0];
        return call(parse) && s.global(parse.callee) === "parseFloat" &&
          parse.arguments.length === 1 &&
          !!value && member(value) && s.key(value) === key &&
          bound(s, value.object, decl.id);
      })
    );
  }
  const inner = s.function(n);
  if (inner?.type !== "ArrowFunctionExpression") return false;
  const fn = [...s.functions(n)][1];
  if (
    fn?.type !== "FunctionDeclaration" || fn.id?.name !== "createTerminalLayout"
  ) return false;
  const result = directReturn(fn);
  if (result?.type !== "ObjectExpression") return false;
  const accessor = (key: string) =>
    result.properties.find((p): p is t.ObjectProperty =>
      p.type === "ObjectProperty" && s.patternProperty(p) === key
    )?.value;
  if (operation === "getBoundingClientRect" && call(n) && member(n.callee)) {
    if (
      inner.body !== n || s.functionName(inner) !== "bounds" ||
      n.arguments.length ||
      !bound(s, n.callee.object, inner.params[0])
    ) return false;
    return ["canvasBounds", "scrollbarBounds"].every((key, index) => {
      const read = accessor(key);
      return read?.type === "ArrowFunctionExpression" && call(read.body) &&
        s.localFunction(read.body.callee) === inner &&
        read.body.arguments.length === 1 &&
        bound(s, read.body.arguments[0], fn.params[index + 1]);
    });
  }
  if (
    (operation === "clientWidth" || operation === "clientHeight") && member(n)
  ) {
    const prop = s.parent.get(n);
    return accessor("size") === inner &&
      inner.body.type === "ObjectExpression" &&
      prop?.type === "ObjectProperty" && inner.body.properties.includes(prop) &&
      prop.value === n &&
      s.patternProperty(prop) ===
        (operation === "clientWidth" ? "width" : "height") &&
      bound(s, n.object, fn.params[0]);
  }
  return false;
}

// Terminal effect slots own cancellable deadlines, repeats and paint, not application state; accept the paired native handles, reject a broken pair in state-lint-terminal_test.ts.
export function terminalSchedule(
  s: ViewSource,
  n: t.Node,
  operation: string,
): boolean {
  if (s.path !== effects || !call(n) || !s.live(n)) return false;
  const pair = operation === "setTimeout"
    ? ["terminalTimeout", "clearTimeout"]
    : operation === "setInterval"
    ? ["terminalRepeat", "clearInterval"]
    : operation === "requestAnimationFrame"
    ? ["terminalFrame", "cancelAnimationFrame"]
    : undefined;
  if (!pair) return false;
  const start = s.function(n), fn = [...s.functions(n)][1];
  if (
    start?.type !== "ArrowFunctionExpression" || start.body !== n ||
    fn?.type !== "FunctionDeclaration" || fn.id?.name !== pair[0] ||
    fn.body?.body.length !== 1
  ) return false;
  const slot = directReturn(fn);
  const owner = call(slot) ? s.localFunction(slot.callee) : undefined;
  if (
    !call(slot) || slot.arguments[0] !== start ||
    owner?.type !== "FunctionDeclaration" ||
    owner.id?.name !== "scheduledEffect" ||
    s.parent.get(owner)?.type !== "Program"
  ) return false;
  if (
    operation === "setInterval"
      ? slot.arguments.length !== 3 ||
        slot.arguments[2]?.type !== "BooleanLiteral" || !slot.arguments[2].value
      : slot.arguments.length !== 2
  ) return false;
  const stop = slot.arguments[1];
  return n.arguments.length ===
      (operation === "requestAnimationFrame" ? 1 : 2) &&
    n.arguments.every((arg, index) => bound(s, arg, start.params[index])) &&
    stop?.type === "ArrowFunctionExpression" && call(stop.body) &&
    s.global(stop.body.callee) === pair[1] &&
    stop.body.arguments.length === 1 &&
    bound(s, stop.body.arguments[0], stop.params[0]) && pairedSlot(s, owner);
}

function pairedSlot(s: ViewSource, owner: t.FunctionDeclaration): boolean {
  const result = directReturn(owner);
  if (result?.type !== "ObjectExpression") return false;
  const cancel = result.properties.find((p) =>
    p.type === "ObjectProperty" && s.patternProperty(p) === "cancel"
  );
  const schedule = result.properties.find((p) =>
    p.type === "ObjectMethod" && s.functionName(p) === "schedule"
  );
  if (cancel?.type !== "ObjectProperty" || schedule?.type !== "ObjectMethod") {
    return false;
  }
  const release = s.localFunction(cancel.value);
  const [replace, assign] = schedule.body.body;
  const replaceCall = replace && childCall(replace);
  const write = assign?.type === "ExpressionStatement" && assign.expression;
  if (
    !release || !replaceCall ||
    s.localFunction(replaceCall.callee) !== release ||
    !write || write.type !== "AssignmentExpression" || write.operator !== "=" ||
    write.left.type !== "Identifier" || !call(write.right) ||
    !bound(s, write.right.callee, owner.params[0])
  ) return false;
  const handle = s.binding(write.left.name, write.left)?.declaration;
  return !!handle &&
    [...nodes(release)].some((node) =>
      call(node) && s.function(node) === release && s.live(node) &&
      bound(s, node.callee, owner.params[1]) && node.arguments.length === 1 &&
      bound(s, node.arguments[0], handle)
    );
}

// Ghostty's input adapter owns wire-facing native event subscriptions; accept the batch's abort-bound sink, reject an unrelated signal in state-lint-terminal_test.ts.
export function terminalListener(
  s: ViewSource,
  n: t.Node,
  operation: string,
): boolean {
  if (
    s.path !== platform || operation !== "addEventListener:computed" ||
    !call(n) ||
    !member(n.callee) || !s.live(n)
  ) return false;
  const listen = s.function(n), owner = [...s.functions(n)][1];
  if (
    listen?.type !== "ObjectMethod" || s.functionName(listen) !== "listen" ||
    owner?.type !== "FunctionDeclaration" ||
    owner.id?.name !== "terminalListeners" ||
    !bound(s, n.callee.object, listen.params[0])
  ) return false;
  const returned = directReturn(owner);
  if (returned !== s.parent.get(listen)) return false;
  const options = n.arguments[2];
  const statement = s.parent.get(n);
  const block = statement && s.parent.get(statement);
  const loop = block && s.parent.get(block);
  if (
    options?.type !== "ObjectExpression" || loop?.type !== "ForOfStatement" ||
    loop.left.type !== "VariableDeclaration" ||
    listen.params[1]?.type !== "RestElement" ||
    !bound(s, loop.right, listen.params[1].argument)
  ) return false;
  const tuple = loop.left.declarations[0]?.id;
  const handler = n.arguments[1];
  if (
    tuple?.type !== "ArrayPattern" ||
    !bound(s, n.arguments[0], tuple.elements[0] ?? undefined) ||
    handler?.type !== "TSAsExpression" ||
    !bound(s, handler.expression, tuple.elements[1] ?? undefined)
  ) return false;
  const prop = options.properties.at(-1);
  const signal = prop?.type === "ObjectProperty" &&
    s.patternProperty(prop) === "signal" && prop.value;
  const wire = signal && member(signal) && s.key(signal) === "signal" &&
    s.ref(signal.object);
  if (
    !wire || wire.keys.length || wire.node.type !== "NewExpression" ||
    s.global(wire.node.callee) !== "AbortController"
  ) return false;
  const release = listen.body.body.at(-1);
  const stop = release?.type === "ReturnStatement"
    ? s.localFunction(release.argument)
    : undefined;
  return !!stop && [...nodes(stop)].some((part) => {
    if (
      !call(part) || !member(part.callee) || !s.live(part) ||
      s.key(part.callee) !== "abort"
    ) return false;
    return s.ref(part.callee.object)?.node === wire.node &&
      part.arguments.length === 0;
  });
}

// GhosttyRuntime owns the two bundled WASM modules, not domain evidence; accept their local import-meta URLs, reject unrelated fetches in state-lint-terminal_test.ts.
export function terminalAsset(
  s: ViewSource,
  n: t.CallExpression | t.OptionalCallExpression,
): boolean {
  if (s.path !== runtime || !s.live(n)) return false;
  const fn = named(s, n, "ghosttyAsset"), choice = n.arguments[0];
  if (
    !fn || n.arguments.length !== 1 ||
    choice?.type !== "ConditionalExpression" ||
    choice.test.type !== "BinaryExpression" || choice.test.operator !== "===" ||
    !bound(s, choice.test.left, fn.params[0]) ||
    s.staticKey(choice.test.right) !== "vt"
  ) return false;
  const bundled = (expr: t.Node, path: string) => {
    const url = s.ref(expr);
    if (
      url?.keys.length !== 0 || url.node.type !== "NewExpression" ||
      s.global(url.node.callee) !== "URL" ||
      url.node.arguments.length !== 2 ||
      s.staticKey(url.node.arguments[0]) !== path
    ) return false;
    const base = url.node.arguments[1];
    return member(base) && s.key(base) === "url" &&
      base.object.type === "MetaProperty" &&
      base.object.meta.name === "import" &&
      base.object.property.name === "meta";
  };
  const awaited = s.parent.get(n);
  const result = directReturn(fn);
  return awaited?.type === "AwaitExpression" &&
    result?.type === "AwaitExpression" &&
    call(result.argument) && member(result.argument.callee) &&
    s.key(result.argument.callee) === "arrayBuffer" &&
    s.ref(result.argument.callee.object)?.node === awaited &&
    bundled(choice.consequent, "./vendor/ghostty-vt.wasm") &&
    bundled(choice.alternate, "./vendor/ghostty-write-pty.wasm");
}
