// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, ViewSource } from "./state-lint-source.ts";
import { nodes, type t } from "./syntax.ts";

const demand = "packages/ui/highlight/source-demand.ts";
const diff = "packages/ui/components/diff-presentation.ts";
const highlight = "packages/ui/highlight/client.ts";

function binding(s: ViewSource, n: t.Node | null | undefined) {
  return n?.type === "Identifier" ? s.binding(n.name, n)?.declaration : n;
}

function method(
  s: ViewSource,
  n: t.Node | null | undefined,
  name: string,
) {
  return call(n) && member(n.callee) && s.key(n.callee) === name
    ? n
    : undefined;
}

function receiver(n: t.CallExpression | t.OptionalCallExpression) {
  return member(n.callee) ? n.callee.object : undefined;
}

/** Recognize the browser ports, not all geometry in the containing modules. */
export function transcriptLayout(s: ViewSource, n: t.Node, op: string) {
  if (s.path !== demand && s.path !== diff || !s.live(n)) return false;
  const owner = [...s.functions(n)].find((f) =>
    f.type === "FunctionDeclaration"
  );
  if (!owner || owner.type !== "FunctionDeclaration") return false;
  const name = owner.id?.name;
  const target = owner.params[0];
  if (s.path === diff && name === "observeDiffFit" && call(n)) {
    const measure = s.function(n);
    const publish = measure?.type === "ArrowFunctionExpression"
      ? measure.body
      : undefined;
    const compare = call(publish) && publish.arguments[0];
    if (
      !call(publish) || binding(s, publish.callee) !== owner.params[1] ||
      publish.arguments.length !== 1 || !compare ||
      compare.type !== "BinaryExpression" || compare.operator !== ">=" ||
      !member(compare.left) || s.key(compare.left) !== "width"
    ) return false;
    const box = method(s, compare.left.object, "getBoundingClientRect");
    const parse = compare.right;
    const css = call(parse) && s.global(parse.callee) === "parseFloat" &&
      parse.arguments.length === 1 &&
      method(s, parse.arguments[0], "getPropertyValue");
    const style = css ? receiver(css) : undefined;
    return !!box && binding(s, receiver(box)) === target &&
      box.arguments.length === 0 && !!css &&
      css.arguments.length === 1 &&
      s.staticKey(css.arguments[0]) === "--diff-split-min" && call(style) &&
      s.global(style.callee) === "getComputedStyle" &&
      style.arguments.length === 1 &&
      binding(s, style.arguments[0]) === target &&
      (n === box || n === style);
  }
  if (
    n.type !== "NewExpression" ||
    !(s.path === demand &&
        (name === "observeRawSource" ||
          name === "observeSourceGroup" && op === "IntersectionObserver") ||
      s.path === diff && name === "observeDiffFit" &&
        op === "ResizeObserver") ||
    s.function(n) !== owner
  ) return false;
  const declaration = s.parent.get(n);
  if (declaration?.type !== "VariableDeclarator") return false;
  const last = owner.body.body.at(-1);
  const release = last?.type === "ReturnStatement" ? last.argument : undefined;
  if (release?.type !== "ArrowFunctionExpression") return false;
  const matches = (value: t.Node, key: string) => {
    const entry = method(s, value, key);
    return entry && binding(s, receiver(entry)) === declaration.id
      ? entry
      : undefined;
  };
  return owner.body.body.some((statement) => {
    const observe = statement.type === "ExpressionStatement" &&
      matches(statement.expression, "observe");
    return observe && observe.arguments.length === 1 &&
      binding(s, observe.arguments[0]) === target;
  }) && [...nodes(release.body)].some((value) => {
    const disconnect = matches(value, "disconnect");
    return disconnect && s.live(value) && disconnect.arguments.length === 0;
  });
}

export function transcriptSchedule(s: ViewSource, n: t.Node, op: string) {
  if (!call(n) || !s.live(n)) return false;
  const owner = s.function(n);
  if (owner?.type !== "FunctionDeclaration") return false;
  const last = owner.body.body.at(-1);
  if (s.path === demand) {
    const allowed = owner.id?.name === "observeSourceSelection"
      ? "selectionchange"
      : owner.id?.name === "observeRawSource"
      ? "scroll"
      : undefined;
    const listen = method(s, n, "addEventListener");
    const element = listen && receiver(listen);
    const release = last?.type === "ReturnStatement"
      ? last.argument
      : undefined;
    if (
      !allowed || op !== `addEventListener:${allowed}` || !element ||
      s.global(element) !== "document" ||
      release?.type !== "ArrowFunctionExpression" ||
      s.staticKey(n.arguments[0]) !== allowed
    ) return false;
    return [...nodes(release.body)].some((value) => {
      const remove = method(s, value, "removeEventListener");
      const target = remove && receiver(remove);
      return remove && target && s.global(target) === "document" &&
        s.live(value) &&
        remove.arguments.length === n.arguments.length &&
        s.staticKey(remove.arguments[0]) === allowed &&
        remove.arguments.slice(1).every((arg, index) =>
          binding(s, arg) === binding(s, n.arguments[index + 1])
        );
    });
  }
  if (
    s.path !== highlight || op !== "queueMicrotask" ||
    owner.id?.name !== "post" ||
    last?.type !== "ExpressionStatement" || last.expression !== n
  ) return false;
  const callback = n.arguments[0];
  if (
    n.arguments.length !== 1 || callback?.type !== "ArrowFunctionExpression" ||
    callback.body.type !== "BlockStatement"
  ) return false;
  const guard = callback.body.body.at(-1);
  if (
    guard?.type !== "IfStatement" || guard.alternate ||
    guard.test.type !== "BinaryExpression" || guard.test.operator !== "===" ||
    guard.test.left.type !== "Identifier" ||
    guard.test.left.name !== "worker" ||
    binding(s, guard.test.right) !== owner.params[0] ||
    guard.consequent.type !== "BlockStatement" ||
    guard.consequent.body.length !== 1
  ) return false;
  const attempt = guard.consequent.body[0];
  if (attempt.type !== "TryStatement" || attempt.block.body.length !== 1) {
    return false;
  }
  const statement = attempt.block.body[0];
  const send = statement.type === "ExpressionStatement" &&
    method(s, statement.expression, "postMessage");
  return !!send && binding(s, receiver(send)) === owner.params[0] &&
    send.arguments.length === 1 && member(send.arguments[0]) &&
    s.key(send.arguments[0]) === "requests";
}
