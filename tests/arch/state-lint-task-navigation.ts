// SPDX-License-Identifier: LGPL-3.0-only
import type { t } from "./syntax.ts";
import { call, member, type ViewSource } from "./state-lint-source.ts";
import { verifiedCrumbLamp } from "./state-lint-crumb-lamp.ts";

const CHROME = "packages/ui/components/ProjectTabs.tsx";
const MEMBERS = "packages/ui/components/TaskMembers.tsx";
const OUTLET = "packages/ui/components/Crumb.tsx";

function taskChrome(
  source: ViewSource,
  report: (node: t.Node, rule: "S17" | "S19", operation: string) => void,
) {
  const { path } = source;
  if (path !== CHROME && path !== MEMBERS && path !== OUTLET) return;
  const method = (node: t.Node) =>
    source.ref(node)?.keys.at(-1) ??
      (node.type === "Identifier" ? node.name : undefined);
  const projection = (
    value: t.Node | undefined,
    field: string,
  ): t.Node | undefined => {
    const ref = source.ref(value);
    if (ref?.keys.join(".") !== field || !call(ref.node)) return;
    const access = ref.node;
    if (method(access.callee) === "taskNavigation") {
      return source.ref(access.callee)?.node;
    }
    const binding = source.ref(access.callee);
    if (binding?.keys.length) return;
    const memo = binding?.node;
    const callback = call(memo) && method(memo.callee) === "createMemo"
      ? source.localFunction(memo.arguments[0])
      : source.localFunction(access.callee);
    const returned = callback && source.output(callback);
    if (
      returned?.length === 1 && call(returned[0]) &&
      method(returned[0].callee) === "taskNavigation"
    ) return callback;
  };
  const straightTitle = (value?: t.Node) => {
    const output = source.localFunction(value);
    const values = output ? source.output(output) : [];
    const read = values.length === 1 ? values[0] : value;
    const ref = source.ref(call(read) ? read.callee : read);
    return ref?.keys.join(".") === "model.sessionTitle";
  };
  const elements = source.all.filter((node): node is t.JSXOpeningElement =>
    node.type === "JSXOpeningElement" && source.live(node)
  );
  const component = (node: t.JSXOpeningElement) => {
    const imported = source.importOrigin(node.name);
    return imported?.name === "default"
      ? imported.module.split("/").at(-1)?.replace(/\.tsx$/, "")
      : node.name.type === "JSXIdentifier"
      ? node.name.name
      : undefined;
  };
  const value = (node: t.JSXOpeningElement, prop: string) =>
    source.jsxValue(node, prop);
  const ownedMembers = (node: t.JSXOpeningElement) => {
    const members = projection(value(node, "members"), "members");
    return members && members ===
        projection(value(node, "selected"), "selected");
  };
  const ownedCrumbs = (node: t.JSXOpeningElement) => {
    const items = value(node, "items");
    if (projection(items, "crumbs")) return true;
    if (!call(items)) return false;
    const memo = source.ref(items.callee)?.node;
    const prepare = call(memo) && method(memo.callee) === "createMemo"
      ? source.localFunction(memo.arguments[0])
      : undefined;
    const output = prepare && source.output(prepare);
    const mapped = output?.length === 1 ? output[0] : undefined;
    return call(mapped) && member(mapped.callee) &&
      source.key(mapped.callee) === "map" &&
      !!projection(mapped.callee.object, "crumbs");
  };
  for (const node of elements) {
    const kind = component(node);
    if (path === CHROME && kind === "TaskMembers" && !ownedMembers(node)) {
      report(
        node,
        "S17",
        "crumb membership must bind task navigation directly",
      );
    }
    if (path === CHROME && kind === "CrumbRow" && !ownedCrumbs(node)) {
      report(node, "S17", "crumb row must bind the navigation projection");
    }
    if (path === CHROME && kind === "ActionButton") {
      const action = value(node, "action");
      const create = [...source.flow(action)].some((part) =>
        part.type === "StringLiteral" && part.value === "task.session.new" ||
        call(part) && method(part.callee) === "onCreateSession"
      );
      if (
        create &&
        !elements.some((other) =>
          ["TaskMembers", "CrumbRow"].includes(component(other) ?? "")
        )
      ) report(node, "S17", "create-in-task without its member outlet");
    }
    if (
      path === CHROME && kind === "TaskTrail" &&
      !straightTitle(value(node, "title"))
    ) {
      report(node, "S19", "session crumb title");
    }
    if (path === OUTLET && kind === "StatusLight" && value(node, "state")) {
      if (!verifiedCrumbLamp(source, node)) {
        report(
          node,
          "S19",
          "crumb lamp and dependencies must bind the same navigation item",
        );
      }
    } else if (kind === "StatusLight" && value(node, "state")) {
      const state = value(node, "state");
      const publication = call(state) && method(state.callee) === "lamp"
        ? source.ref(state.arguments[0])
        : undefined;
      const dependencies = source.ref(value(node, "dependencies"));
      const subject = (side: t.Node) =>
        call(side) ? source.ref(side.callee)?.node : source.ref(side)?.node;
      const identity = (side: t.Node) => {
        const ref = source.ref(call(side) ? side.callee : side);
        const root = subject(side);
        if (root?.type !== "Identifier") return undefined;
        return [
          source.binding(root.name, root)?.declaration ?? root.name,
          ref?.keys.join("."),
          call(side) ? side.arguments.length : -1,
        ];
      };
      const lampSubject = publication && identity(publication.node);
      const dependencySubject = dependencies && identity(dependencies.node);
      if (
        publication?.keys.join(".") !== "lamp" ||
        dependencies?.keys.join(".") !== "dependencies" ||
        !lampSubject || !dependencySubject ||
        !lampSubject.every((part, at) => part === dependencySubject[at]) ||
        call(publication.node) && publication.node.arguments.length !== 0
      ) report(node, "S19", "lamp and dependencies must bind the same row");
    }
  }
  if (path === CHROME) {
    for (const node of source.all) {
      if (
        node.type === "JSXAttribute" && node.name.type === "JSXIdentifier" &&
        node.name.name === "data-status" &&
        [...source.flow(node.value)].some((part) =>
          member(part) && source.key(part) === "sessionID"
        )
      ) {
        report(
          node,
          "S19",
          "task status belongs to the task, not the open session",
        );
      }
    }
  }
}

/** Check the named route, command, collection and chrome authority boundaries. */
export function taskNavigationContract(
  source: ViewSource,
  report: (
    node: t.Node,
    rule: "S17" | "S18" | "S19",
    operation: string,
  ) => void,
): void {
  taskChrome(source, report);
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
      (path === "packages/client/server-resources.ts" ||
        path === "packages/client/server-session-rows.ts") &&
      method === "rows" &&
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
