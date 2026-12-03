// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { nodes, property, type t } from "./syntax.ts";

const navigation = "packages/client/shell-navigation.ts";
const eligibility = "packages/client/session-actions.ts";
const tabs = "packages/client/tabs.ts";
const taskNavigation = "packages/client/task-navigation.ts";
const inbox = "core/features/inbox.ts";
const inboxTasks = "core/features/inbox-tasks.ts";
const creation = "core/features/task-create.ts";
const clientInbox = "packages/client/inbox.ts";
const shell = "packages/ui/shell/Shell.tsx";
const images = "packages/ui/features/images.tsx";

function named(source: Source, key: string): t.Node {
  const node = source.all.find((node) =>
    node.type === "VariableDeclarator" && property(node.id) === key ||
    node.type === "FunctionDeclaration" && node.id?.name === key ||
    node.type === "ObjectMethod" && property(node.key) === key ||
    node.type === "ObjectProperty" && property(node.key) === key
  );
  assert(node, `${source.path}: missing ${key} owner`);
  return node;
}

function guardedBy(
  source: Source,
  start: t.Node,
  predicate: (node: t.Node) => boolean,
): boolean {
  let node = start;
  for (
    let outer = source.parent.get(node);
    outer;
    outer = source.parent.get(node)
  ) {
    if (outer.type === "IfStatement" && node === outer.consequent) {
      // A conjunct is required; an alternative is not a guard.
      const required = (test: t.Node): boolean =>
        predicate(test) || test.type === "LogicalExpression" &&
          test.operator === "&&" &&
          (required(test.left) || required(test.right));
      if (required(outer.test)) return true;
    }
    node = outer;
  }
  return false;
}

function explicitCause(node: t.Node): boolean {
  return node.type === "BinaryExpression" && node.operator === "===" &&
    property(node.left) === "cause" && property(node.right) === "explicit";
}

function requiresExplicitCause(
  source: Source,
  node: t.Node | undefined,
): boolean {
  const check = source.value(node);
  return !!check && (explicitCause(check) ||
    check.type === "LogicalExpression" && check.operator === "&&" &&
      (requiresExplicitCause(source, check.left) ||
        requiresExplicitCause(source, check.right)));
}

function field(source: Source, input: t.Node, key: string) {
  const object = source.value(input);
  if (object?.type === "ObjectExpression") {
    for (const item of object.properties) {
      if (item.type === "ObjectProperty" && property(item.key) === key) {
        return item.value;
      }
    }
  }
}

function writerViolations(source: Source): string[] {
  const { path } = source;
  const errors: string[] = [];
  for (const call of source.calls("setOpened")) {
    const third = source.value(call.arguments[2]);
    const second = source.value(call.arguments[1]);
    if (path === creation && third?.type === "BooleanLiteral" && third.value) {
      continue;
    }
    if (
      path === inbox && third?.type === "Identifier" && third.name === "opened"
    ) {
      continue; // validated boolean in the sessions.opened protocol owner
    }
    if (
      path === inboxTasks && third?.type === "BooleanLiteral" &&
      (!third.value ||
        guardedBy(source, call, (n) => source.name(n) === "p.explicit"))
    ) continue;
    if (
      path === navigation &&
      (source.name(call.callee)?.endsWith(".setOpened") &&
          second?.type === "Identifier" && second.name === "opened" ||
        second?.type === "BooleanLiteral" && (!second.value ||
            guardedBy(
              source,
              call,
              (node) => requiresExplicitCause(source, node),
            )))
    ) continue;
    errors.push("setOpened outside explicit Open, Close or creation");
  }
  for (const call of source.calls("call")) {
    const method = source.string(call.arguments[0]);
    if (method === "sessions.opened" && path !== clientInbox) {
      errors.push("sessions.opened outside the inbox writer");
    }
    if (method === "tasks.open") {
      const explicit = source.value(
        field(source, call.arguments[1], "explicit"),
      );
      if (path !== navigation || !requiresExplicitCause(source, explicit)) {
        errors.push("tasks.open can mark Open without explicit route cause");
      }
    }
  }
  return errors;
}

const kindFacts =
  /^(?:parentID|rootID|helper|isHelper|isRoot|isAssignedTaskRoot|isDiscoveredRoot)$/;
function kindReads(source: Source, scope: t.Node): string[] {
  return [...nodes(scope)].flatMap((node) => {
    if (!source.live(node)) return [];
    const name = source.name(node)?.split(".").at(-1);
    const parent = source.parent.get(node);
    if (
      name === "parentID" && source.path === navigation &&
      parent?.type === "LogicalExpression" && parent.operator === "??" &&
      parent.left === node
    ) {
      const branch = source.parent.get(parent);
      // Delete's fallback is not the Close handoff.
      if (
        branch?.type === "ConditionalExpression" &&
        branch.alternate === parent &&
        branch.test.type === "BinaryExpression" &&
        branch.test.operator === "===" &&
        property(branch.test.left) === "disposition" &&
        source.string(branch.test.right) === "kept"
      ) return [];
    }
    // A member expression is one read, not a read of its property identifier.
    if (
      (parent?.type === "MemberExpression" ||
        parent?.type === "OptionalMemberExpression") &&
      parent.property === node && !parent.computed
    ) return [];
    return name && kindFacts.test(name) ? [name] : [];
  });
}

function memberListErrors(source: Source, scope: t.Node): string[] {
  const below = [...nodes(scope)];
  const name = (node: t.Node) => source.name(node)?.split(".").at(-1) ?? "";
  const names = below.filter((node) => source.live(node)).map(name);
  const forbidden = names.filter((key) =>
    /^(?:crumbs|trail|taskNavigation|openedMarks|opened|roots)$/.test(key)
  );
  return names.includes("members") && !forbidden.length ? [] : [
    "task list must read all published members, not roots or visible crumbs",
  ];
}

function isTaskMembersGetter(source: Source, input: t.Node | undefined) {
  const getter = source.value(input);
  return getter?.type === "ArrowFunctionExpression" &&
    getter.body.type === "CallExpression" &&
    source.name(getter.body.callee) === "useShellPorts.taskMembers" &&
    getter.body.arguments.length === 1 &&
    property(getter.body.arguments[0]) === "taskID";
}

function imagesMembershipWired(source: Source): boolean {
  const panel = source.all.find((node): node is t.JSXOpeningElement =>
    node.type === "JSXOpeningElement" && property(node.name) === "TaskImages" &&
    source.live(node)
  );
  if (!panel) return false;
  // The branch base passes the getter as a prop; ride owns the model here.
  const models = source.calls("createTaskImages");
  if (!models.length) {
    return isTaskMembersGetter(source, source.attr(panel, "members"));
  }
  const groups = source.value(source.attr(panel, "groups"));
  if (
    groups?.type !== "CallExpression" ||
    groups.callee.type !== "MemberExpression" ||
    property(groups.callee.property) !== "groups"
  ) return false;
  const model = source.value(groups.callee.object);
  if (!model || !models.some((call) => call === model)) return false;
  const writes = source.calls("members").filter(
    function writesRenderedModel(call) {
      return call.callee.type === "MemberExpression" &&
        source.value(call.callee.object) === model;
    },
  );
  if (writes.length !== 1) return false;
  return source.calls("createEffect").some(
    function feedsTaskMembership(effect) {
      const [getter, callback] = effect.arguments;
      return isTaskMembersGetter(source, getter) &&
        callback?.type === "ArrowFunctionExpression" &&
        callback.body.type === "UnaryExpression" &&
        callback.body.operator === "void" &&
        callback.body.argument === writes[0] &&
        writes[0].arguments.length === 1 &&
        writes[0].arguments[0].type === "Identifier" &&
        callback.params[0]?.type === "Identifier" &&
        writes[0].arguments[0].name === callback.params[0].name;
    },
  );
}

Deno.test("D85/D103: Open writes are owned by explicit session Open and creation", async () => {
  const candidates = [...await productionSources()].filter(([path, text]) =>
    !path.endsWith(".css") &&
    /setOpened|sessions\.opened|tasks\.open/.test(text) &&
    path !== "packages/ui/components/DialogHost.tsx"
  );
  for (const [path, text] of candidates) {
    assertEquals(writerViolations(new Source(text, path)), [], path);
  }
});

Deno.test("D85/D103: Open, Close and visible ancestry ignore session kind", async () => {
  for (
    const [path, scopes] of [
      [navigation, [
        "admitSessionRoute",
        "resolveSessionRoute",
        "releaseSession",
      ]],
      [eligibility, ["eligibility"]],
      [tabs, ["trail"]],
    ] as const
  ) {
    const source = new Source(await Deno.readTextFile(path), path);
    for (const scope of scopes) {
      assertEquals(
        kindReads(source, named(source, scope)),
        [],
        `${path}: ${scope}`,
      );
    }
  }
  const source = new Source(
    await Deno.readTextFile(taskNavigation),
    taskNavigation,
  );
  const current = named(source, "current");
  // Roots order the publication, never seed it. Only the filtered ancestry
  // and the opened inventory can feed the session row builder.
  const sessions = [...nodes(current)].find((node) =>
    node.type === "VariableDeclarator" && property(node.id) === "sessions"
  );
  assert(sessions);
  const emitted = [...nodes(sessions)].filter((node) =>
    node.type === "CallExpression" && property(node.callee) === "session"
  );
  assertEquals(
    emitted.map((call) =>
      call.type === "CallExpression" &&
      source.text.slice(call.arguments[0].start!, call.arguments[0].end!)
    ),
    ["item.id", "id", "item.id"],
  );
});

Deno.test("D85/D103: per-task Images reads the task membership projection", async () => {
  const model = new Source(await Deno.readTextFile(tabs), tabs);
  assertEquals(memberListErrors(model, named(model, "taskMembers")), []);
  const composition = new Source(await Deno.readTextFile(shell), shell);
  const calls = composition.calls("taskMembers");
  assert(
    calls.some((call) =>
      [...nodes(named(composition, "taskMembers"))].includes(call)
    ),
  );
  const view = new Source(await Deno.readTextFile(images), images);
  assert(
    imagesMembershipWired(view),
    "Images must consume full task membership",
  );
});

Deno.test("D85/D103 Images guard follows membership into the rendered model", () => {
  const getter = "shell.taskMembers(taskID)";
  const writer = "createEffect(members, (value) => void model.members(value));";
  const jsx = "<TaskImages groups={model.groups()} />;";
  const current = `
    const shell = useShellPorts();
    const members = () => ${getter};
    const model = createTaskImages({});
    ${writer}
    ${jsx}
  `;
  const legacy = `const shell = useShellPorts();
    <TaskImages members={() => ${getter}} />;`;
  for (const text of [current, legacy]) {
    assert(imagesMembershipWired(new Source(text, images)), text);
  }
  for (
    const text of [
      legacy.replace(getter, "shell.taskNavigation().crumbs"),
      current.replace(getter, "shell.taskNavigation().crumbs"),
      current.replace(getter, `${getter}.filter(member => member.opened)`),
      current.replace("model.members(value)", "model.members(trail().crumbs)"),
      current.replace(writer, "if (false) { " + writer + " }"),
      current.replace(jsx, `${jsx} model.members(trail().crumbs);`),
      current.replace(jsx, "<TaskImages groups={other.groups()} />;"),
    ]
  ) {
    assert(!imagesMembershipWired(new Source(text, images)), text);
  }
});

Deno.test("D85/D103 guards reject incidental writers and kind-based visibility", () => {
  for (
    const [path, text] of [
      [
        navigation,
        `if (cause === "explicit" || restore) setOpened(target, true);`,
      ],
      [navigation, `rpc.call("tasks.open", { explicit: true });`],
      [
        shell,
        `const method = "sessions.opened"; rpc.call(method, {opened: true});`,
      ],
      [inboxTasks, `setOpened(user, id, true, tx);`],
    ]
  ) {
    assert(writerViolations(new Source(text, path)).length > 0, text);
  }
  for (
    const text of [
      `const parent = entry.parentID; return !parent || opened.has(id);`,
      `const isRoot = membership["rootID"] === id; return shown || isRoot;`,
      `return !isAssignedTaskRoot(entry, entry.id, task.id);`,
    ]
  ) {
    const source = new Source(text);
    assert(kindReads(source, source.tree).length > 0, text);
  }
  for (
    const text of [
      `const taskMembers = () => trail().crumbs;`,
      `const taskMembers = () => group.members.filter(id => openedMarks().has(id));`,
      `const taskMembers = () => group.roots.map(member);`,
    ]
  ) {
    const source = new Source(text);
    assert(
      memberListErrors(source, named(source, "taskMembers")).length > 0,
      text,
    );
  }
});
