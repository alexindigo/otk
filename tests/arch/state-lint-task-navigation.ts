// SPDX-License-Identifier: LGPL-3.0-only
import type { t } from "./syntax.ts";
import { type ViewSource } from "./state-lint-source.ts";

/** Check the named route, command and collection authority boundaries. The
 * actual member outlet is a separate T2 consumer; ancestry is not its proof. */
export function taskNavigationContract(
  source: ViewSource,
  report: (node: t.Node, rule: "S17" | "S18", operation: string) => void,
): void {
  const name = (node?: t.Node | null) =>
    node?.type === "Identifier"
      ? node.name
      : node?.type === "StringLiteral"
      ? node.value
      : undefined;
  const resolved = (node: t.Node | null | undefined, expected: string) =>
    source.ref(node)?.keys.includes(expected) ||
    [...source.flow(node)].some((value) =>
      name(value) === expected ||
      value.type === "MemberExpression" && name(value.property) === expected ||
      source.ref(value)?.keys.includes(expected)
    );
  const { path } = source;
  for (const node of source.all) {
    if (
      path === "packages/client/tabs.ts" &&
      node.type === "AssignmentExpression" &&
      node.left.type === "MemberExpression" &&
      ["selected", "sessionID"].includes(name(node.left.property) ?? "")
    ) {
      report(node, "S17", "copied tab selection");
    }
    if (
      path === "packages/client/shell-navigation.ts" &&
      node.type === "VariableDeclarator" && name(node.id) === "activeTask"
    ) {
      report(node, "S18", "private task target");
    }
    if (node.type !== "CallExpression") continue;
    const method = node.callee.type === "MemberExpression"
      ? name(node.callee.property)
      : name(node.callee);
    if (
      path === "packages/client/server-resources.ts" && method === "rows" &&
      node.callee.type === "MemberExpression" &&
      name(node.callee.object) === "tree" &&
      !resolved(node.arguments[6], "discoveredMembership")
    ) {
      report(node, "S17", "Sessions tree roster");
    }
    if (
      path === "packages/client/shell-navigation.ts" && method === "call" &&
      resolved(node.arguments[0], "tasks.addSession")
    ) {
      report(node, "S18", "create then attach");
    }
    if (
      path === "packages/ui/components/ProjectTabs.tsx" &&
      method === "onCreateSession" &&
      !resolved(node.arguments[0], "intent")
    ) {
      report(node, "S18", "task chrome create");
    }
  }
}
