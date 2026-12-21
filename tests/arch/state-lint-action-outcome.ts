// SPDX-License-Identifier: LGPL-3.0-only
import { call, type ViewSource } from "./state-lint-source.ts";
import { property, type t } from "./syntax.ts";

/** Guarded releases must publish their refusal instead of returning a bare
 * false to a command/menu that cannot explain it. This check names the release
 * boundary, not whatever view happens to invoke it. */
export function releaseOutcomes(
  s: ViewSource,
  emit: (node: t.Node, operation: string) => void,
) {
  if (s.path !== "packages/client/shell-navigation.ts") return;
  const named = (name: string) =>
    s.all.find((n): n is t.VariableDeclarator =>
      n.type === "VariableDeclarator" && n.id.type === "Identifier" &&
      n.id.name === name
    );
  const release = named("releaseSession")?.init;
  const feedback = named("releaseFeedback")?.init;
  const forwards = (
    value: t.Node | undefined,
    owner: t.Node | null | undefined,
  ) => !!owner && call(value) && s.ref(value.callee)?.node === owner;
  for (const n of s.all) {
    if (n.type !== "ReturnStatement" || !s.live(n)) continue;
    const fn = s.function(n);
    if (!fn) continue;
    const name = fn === release
      ? "releaseSession"
      : fn.type === "ObjectMethod" && !fn.computed
      ? property(fn.key)
      : undefined;
    if (
      !name || !["releaseSession", "closeNested", "removeServer"].includes(name)
    ) continue;
    const value = s.ref(n.argument)?.node;
    if (value?.type === "BooleanLiteral" && value.value) continue;
    if (forwards(value, feedback)) continue;
    if (
      name === "closeNested" && value?.type === "AwaitExpression" &&
      forwards(value.argument, release)
    ) continue;
    emit(n, name);
  }
}
