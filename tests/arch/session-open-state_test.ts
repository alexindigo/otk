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
const taskWrites = "core/features/inbox-task-writes.ts";
const seenWrites = "core/features/inbox-seen-writes.ts";
const creationWrites = "core/features/created-session-commands.ts";
const inboxCommands = "core/storage/inbox-commands.ts";
const durableWorker = "core/storage/durable-worker.ts";
const openedMethod = "sessions.opened";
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

type Call = t.CallExpression | t.OptionalCallExpression;

// Unlike the legacy client RPC checks, a positive owner proof cannot borrow
// a field that a later spread would overwrite.
function ownField(source: Source, input: t.Node, key: string) {
  const object = source.value(input);
  if (object?.type !== "ObjectExpression") return;
  for (const item of [...object.properties].reverse()) {
    if (item.type === "SpreadElement") return;
    const name = item.computed ? source.string(item.key) : property(item.key);
    if (name === undefined) return;
    if (name === key) return item.type === "ObjectProperty" ? item.value : item;
  }
}

function from(
  source: Source,
  call: Call,
  module: string,
  name: string,
): boolean {
  const imported = source.imported(call.callee);
  return imported?.module === module && imported.name === name;
}

function reads(
  source: Source,
  node: t.Node | undefined,
  declaration: t.Node | undefined,
  ...fields: string[]
): boolean {
  const access = source.access(node);
  return !!access && access.binding.declaration === declaration &&
    access.fields.length === fields.length &&
    fields.every((field, i) => field === access.fields[i]);
}

function returned(node: t.Node) {
  if (node.type !== "BlockStatement") return;
  const last = node.body.at(-1);
  if (last?.type === "ReturnStatement") return last.argument;
}

function rpcOptions(source: Source, method: string) {
  const registrations = source.calls("register").filter((call) =>
    source.string(call.arguments[0]) === method
  );
  return registrations.length === 1 ? registrations[0].arguments[1] : undefined;
}

function parameterField(pattern: t.Node | undefined, key: string) {
  if (pattern?.type !== "ObjectPattern") return;
  return pattern.properties.find((item): item is t.ObjectProperty =>
    item.type === "ObjectProperty" && !item.computed &&
    property(item.key) === key
  )?.value;
}

/** Prove the shared implementation, not just a caller with the right spelling. */
function sessionOpenWrite(source: Source): Call | undefined {
  if (source.path !== seenWrites) return;
  return source.calls("setOpened").find((call) => {
    const owner = source.function(call);
    return owner?.type === "FunctionDeclaration" && !owner.async &&
      owner.id?.name === "writeSessionOpened" &&
      source.parent.get(owner)?.type === "ExportNamedDeclaration" &&
      reads(source, call.callee, owner.params[1], "setOpened") &&
      reads(source, call.arguments[0], owner.params[4]) &&
      reads(
        source,
        call.arguments[1],
        parameterField(owner.params[3], "sessionID"),
        "sessionID",
      ) &&
      reads(
        source,
        call.arguments[2],
        parameterField(owner.params[3], "opened"),
        "opened",
      ) &&
      reads(source, call.arguments[3], owner.params[2]);
  });
}

function usesSessionOpenWriter(
  source: Source,
  call: Call,
  module: string,
  shared: Source | undefined,
): boolean {
  return from(source, call, module, "writeSessionOpened") &&
    !!shared && !!sessionOpenWrite(shared);
}

/** Preparation can add a proof, but receives the original validated Open. */
function preparedOpenInput(
  source: Source,
  input: t.Node,
  ctx: t.Node,
  sessionID: t.Node | undefined,
  opened: t.Node | undefined,
): boolean {
  const prepared = source.value(input);
  if (prepared?.type !== "AwaitExpression") return false;
  const call = prepared.argument;
  if (
    call.type !== "CallExpression" ||
    call.callee.type !== "MemberExpression" || call.callee.computed ||
    call.callee.object.type !== "ThisExpression" ||
    call.callee.property.type !== "PrivateName" ||
    call.callee.property.id.name !== "prepareOpenedWrite" ||
    !reads(source, call.arguments[0], ctx) ||
    !reads(source, call.arguments[1], sessionID, "sessionID") ||
    !reads(source, call.arguments[2], opened, "opened")
  ) return false;
  let body: t.Node | undefined = source.parent.get(call);
  while (body && body.type !== "ClassBody") body = source.parent.get(body);
  const prepare = body?.type === "ClassBody"
    ? body.body.find((node): node is t.ClassPrivateMethod =>
      node.type === "ClassPrivateMethod" &&
      node.key.id.name === "prepareOpenedWrite"
    )
    : undefined;
  if (!prepare?.async) return false;
  const result = returned(prepare.body);
  // The proof is populated in place, so value() correctly refuses to treat the
  // whole object as immutable. Its original scalar fields still need proving.
  const binding = result?.type === "Identifier"
    ? source.binding(result.name, result)
    : undefined;
  if (binding) {
    if (binding.mutable || binding.scope !== prepare.body) return false;
    for (const node of nodes(prepare.body)) {
      const target = node.type === "AssignmentExpression"
        ? node.left
        : node.type === "UpdateExpression"
        ? node.argument
        : undefined;
      if (!target) continue;
      let root: t.Node = target;
      while (
        root.type === "MemberExpression" ||
        root.type === "OptionalMemberExpression"
      ) root = root.object;
      if (
        root.type !== "Identifier" ||
        source.binding(root.name, root) !== binding
      ) continue;
      if (
        node.type !== "AssignmentExpression" || node.operator !== "=" ||
        target.type !== "MemberExpression" || target.object !== root ||
        (target.computed
            ? source.string(target.property)
            : property(target.property)) !==
          "proof"
      ) return false;
    }
  }
  const value = binding && !binding.mutable
    ? binding.value
    : source.value(result);
  return !!value &&
    reads(source, ownField(source, value, "sessionID"), prepare.params[1]) &&
    reads(source, ownField(source, value, "opened"), prepare.params[2]);
}

/** The named, validated command must return before the direct fixture fallback. */
function fixtureOpenWrite(source: Source, shared?: Source): Call | undefined {
  const options = rpcOptions(source, openedMethod);
  if (!options) return;
  const execution = ownField(source, options, "execution");
  const decode = ownField(source, options, "params");
  const handler = ownField(source, options, "handler");
  if (
    !execution || source.string(ownField(source, execution, "durable")) !==
      openedMethod ||
    decode?.type !== "ArrowFunctionExpression" ||
    decode.body.type !== "BlockStatement" || decode.body.body.length !== 2 ||
    handler?.type !== "ArrowFunctionExpression" ||
    handler.body.type !== "BlockStatement"
  ) return;
  const [check] = decode.body.body;
  const decoded = returned(decode.body);
  if (
    check.type !== "IfStatement" || check.alternate ||
    (check.consequent.type !== "ThrowStatement" &&
      !(check.consequent.type === "BlockStatement" &&
        check.consequent.body.length === 1 &&
        check.consequent.body[0].type === "ThrowStatement")) ||
    check.test.type !== "BinaryExpression" || check.test.operator !== "!==" ||
    check.test.left.type !== "UnaryExpression" ||
    check.test.left.operator !== "typeof" ||
    !reads(source, check.test.left.argument, decode.params[0], "opened") ||
    source.string(check.test.right) !== "boolean" || !decoded ||
    !reads(
      source,
      ownField(source, decoded, "opened"),
      decode.params[0],
      "opened",
    )
  ) return;

  const [ctx, params] = handler.params;
  const sessionID = parameterField(params, "sessionID");
  const opened = parameterField(params, "opened");
  const gate = handler.body.body.at(-2);
  if (
    gate?.type !== "IfStatement" || gate.alternate ||
    !reads(source, gate.test, ctx, "execution", "localCommand") ||
    gate.consequent.type !== "BlockStatement" ||
    gate.consequent.body.length !== 1
  ) return;
  const ack = returned(gate.consequent);
  if (
    ack?.type !== "MemberExpression" || ack.computed ||
    property(ack.property) !== "value" || ack.object.type !== "AwaitExpression"
  ) return;
  const dispatch = ack.object.argument;
  if (
    dispatch.type !== "CallExpression" ||
    !reads(source, dispatch.callee, ctx, "execution", "localCommand") ||
    dispatch.arguments.length !== 1
  ) return;
  const command = dispatch.arguments[0];
  const input = ownField(source, command, "input");
  if (
    source.string(ownField(source, command, "name")) !== openedMethod ||
    !input ||
    !(reads(source, ownField(source, input, "opened"), opened, "opened") &&
        reads(
          source,
          ownField(source, input, "sessionID"),
          sessionID,
          "sessionID",
        ) || preparedOpenInput(source, input, ctx, sessionID, opened))
  ) return;

  const direct = returned(handler.body);
  if (
    direct?.type !== "CallExpression" ||
    !from(source, direct, "../requests/policies.ts", "localWrite") ||
    !reads(source, direct.arguments[0], ctx)
  ) return;
  const effect = direct.arguments[1];
  if (effect?.type !== "ArrowFunctionExpression" || effect.async) return;
  const write = source.value(returned(effect.body));
  const stores = write?.type === "CallExpression"
    ? source.access(write.arguments[0])?.binding.declaration
    : undefined;
  if (
    write?.type === "CallExpression" &&
    usesSessionOpenWriter(source, write, "./inbox-seen-writes.ts", shared) &&
    reads(source, write.arguments[0], stores, "tasks") &&
    reads(source, write.arguments[1], stores, "seen") &&
    reads(source, write.arguments[2], effect.params[0]) &&
    source.value(write.arguments[3]) === source.value(input)
  ) return write;
  return source.calls("setOpened").find((call) =>
    source.function(call) === effect &&
    reads(source, call.arguments[1], sessionID, "sessionID") &&
    reads(source, call.arguments[2], opened, "opened") &&
    reads(source, call.arguments[3], effect.params[0])
  );
}

function workerOpenWrite(source: Source, shared?: Source): Call | undefined {
  const registry = named(source, "inboxCompletionRegistry");
  if (registry.type !== "FunctionDeclaration") return;
  const table = returned(registry.body);
  if (!table) return;
  const completion = ownField(source, table, openedMethod);
  if (completion?.type !== "FunctionExpression" || completion.async) return;
  const result = returned(completion.body);
  if (result?.type !== "ObjectExpression") return;
  const spread = result.properties[0];
  if (spread?.type !== "SpreadElement") return;
  const command = source.value(spread.argument);
  if (
    command?.type !== "CallExpression" ||
    source.string(command.arguments[0]) !== openedMethod ||
    !reads(source, command.arguments[1], completion.params[0]) ||
    !reads(source, command.arguments[2], completion.params[1])
  ) return;
  const helper = source.access(command.callee)?.binding.callable;
  const effect = command.arguments[3];
  if (
    helper?.type !== "FunctionDeclaration" || helper.async ||
    source.parent.get(helper) !== registry.body ||
    effect?.type !== "ArrowFunctionExpression" || effect.async ||
    !source.calls("completeLocalTransaction").some((call) =>
      source.function(call) === helper &&
      from(
        source,
        call,
        "../requests/local-completion.ts",
        "completeLocalTransaction",
      ) && reads(source, call.arguments[0], helper.params[2]) &&
      reads(source, call.arguments[1], helper.params[3])
    )
  ) return;
  const [input] = completion.params;
  const write = source.value(
    effect.body.type === "BlockStatement" ? returned(effect.body) : effect.body,
  );
  if (
    write?.type === "CallExpression" &&
    usesSessionOpenWriter(
      source,
      write,
      "../features/inbox-seen-writes.ts",
      shared,
    ) &&
    reads(source, write.arguments[0], registry.params[0]) &&
    reads(source, write.arguments[1], registry.params[1]) &&
    reads(source, write.arguments[2], effect.params[0]) &&
    reads(source, write.arguments[3], input) &&
    reads(source, write.arguments[4], input, "key", "principal")
  ) return write;
  return source.calls("setOpened").find((call) =>
    source.function(call) === effect &&
    reads(source, call.callee, registry.params[1], "setOpened") &&
    reads(source, call.arguments[0], input, "key", "principal") &&
    reads(source, call.arguments[1], input, "sessionID") &&
    reads(source, call.arguments[2], input, "opened") &&
    reads(source, call.arguments[3], effect.params[0])
  );
}

function workerCallsInboxRegistry(source: Source): boolean {
  return source.calls("inboxCompletionRegistry").some((call) => {
    const registry = source.function(call);
    if (
      registry?.type !== "ObjectMethod" || registry.computed ||
      property(registry.key) !== "registry" ||
      !from(source, call, "./inbox-commands.ts", "inboxCompletionRegistry")
    ) return false;
    const spread = source.parent.get(call);
    const definition = source.parent.get(registry);
    const runner = definition?.type === "ObjectExpression"
      ? source.parent.get(definition)
      : undefined;
    const seen = source.value(call.arguments[1]);
    const seenType = seen?.type === "NewExpression"
      ? source.imported(seen.callee)
      : undefined;
    return spread?.type === "SpreadElement" &&
      source.parent.get(spread) === returned(registry.body) &&
      runner?.type === "CallExpression" &&
      runner.arguments[0] === definition && !source.function(runner) &&
      from(source, runner, "@otk/store", "runWriterWorker") &&
      seenType?.module === "@otk/store" && seenType.name === "Seen" &&
      seen?.type === "NewExpression" &&
      reads(source, seen.arguments[0], registry.params[0]);
  });
}

function sharedOpenWriter(source: Source, call: Call): boolean {
  if (source.path === seenWrites) return sessionOpenWrite(source) === call;
  const owner = source.function(call);
  const opened = call.arguments[2];
  if (
    owner?.type !== "FunctionDeclaration" || opened?.type !== "BooleanLiteral"
  ) {
    return false;
  }
  if (source.path === creationWrites) {
    return owner.id?.name === "placeCreatedTask" && opened.value &&
      reads(source, call.callee, owner.params[1], "setOpened") &&
      reads(source, call.arguments[3], owner.params[5]);
  }
  if (source.path !== taskWrites) return false;
  return reads(source, call.callee, owner.params[1], "setOpened") &&
    reads(source, call.arguments[3], owner.params[2]) &&
    (opened.value
      ? owner.id?.name === "reopenTask" &&
        guardedBy(
          source,
          call,
          (node) => reads(source, node, owner.params[3], "retain"),
        )
      : owner.id?.name === "closeTask");
}

function taskRetainRequiresExplicit(source: Source): boolean {
  const options = rpcOptions(source, "tasks.open");
  if (!options) return false;
  const handler = ownField(source, options, "handler");
  if (handler?.type !== "ArrowFunctionExpression") return false;
  const dispatch = returned(handler.body);
  if (
    dispatch?.type !== "CallExpression" ||
    source.name(dispatch.callee) !== "writeCommand"
  ) return false;
  const command = dispatch.arguments[1];
  const input = command && ownField(source, command, "input");
  const retain = input && ownField(source, input, "retain");
  return !!command &&
    source.string(ownField(source, command, "name")) === "tasks.open" &&
    retain?.type === "LogicalExpression" && retain.operator === "&&" &&
    reads(
      source,
      retain.left,
      parameterField(handler.params[1], "explicit"),
      "explicit",
    );
}

function directTaskReopenValid(source: Source, call: Call): boolean {
  const owner = source.function(call);
  if (
    owner?.type !== "FunctionDeclaration" || owner.id?.name !== "reopenTask"
  ) return false;
  if (
    !guardedBy(
      source,
      call,
      (node) => reads(source, node, owner.params[3], "retain"),
    )
  ) return false;
  const options = rpcOptions(source, "tasks.open");
  const handler = options && ownField(source, options, "handler");
  if (handler?.type !== "ArrowFunctionExpression") return false;
  const explicitParam = parameterField(handler.params[1], "explicit");
  const callers = source.calls("reopenTask");
  if (!callers.length) return false;
  return callers.every((caller) => {
    const input = caller.arguments[3];
    const retain = input && ownField(source, input, "retain");
    return retain !== undefined && (
      reads(source, retain, explicitParam, "explicit") ||
      retain.type === "LogicalExpression" && retain.operator === "&&" &&
        reads(source, retain.left, explicitParam, "explicit")
    );
  });
}

function directAddedProjectPlacement(source: Source, call: Call): boolean {
  const place = source.function(call);
  if (place?.type !== "FunctionDeclaration" || place.id?.name !== "place") {
    return false;
  }
  const parent = source.parent.get(place);
  const owner = parent && source.function(parent);
  if (
    owner?.type !== "ClassPrivateMethod" ||
    owner.key.id.name !== "completeAddedProject"
  ) return false;
  const third = source.value(call.arguments[2]);
  return third?.type === "BooleanLiteral" && third.value &&
    reads(source, call.arguments[3], place.params[0]) &&
    source.calls("create").some((create) => source.function(create) === place);
}

function writerViolations(
  source: Source,
  worker = false,
  shared?: Source,
): string[] {
  const { path } = source;
  const errors: string[] = [];
  const owned = worker && path === inboxCommands
    ? workerOpenWrite(source, shared)
    : worker && path === inbox
    ? fixtureOpenWrite(source, shared)
    : undefined;
  if (worker && (path === inboxCommands || path === inbox) && !owned) {
    errors.push(
      "sessions.opened must use the named worker completion and its exact transaction",
    );
  }
  if (worker && path === inboxTasks && !taskRetainRequiresExplicit(source)) {
    errors.push("tasks.open can retain Open without explicit intent");
  }
  if (
    worker && path !== durableWorker &&
    source.calls("inboxCompletionRegistry").some((call) =>
      source.imported(call.callee)?.name === "inboxCompletionRegistry"
    )
  ) errors.push("only the worker may compose the inbox completion registry");
  for (const call of source.calls("setOpened")) {
    const third = source.value(call.arguments[2]);
    const second = source.value(call.arguments[1]);
    if (call === owned || worker && sharedOpenWriter(source, call)) continue;
    if (path === creation && third?.type === "BooleanLiteral" && third.value) {
      continue;
    }
    if (
      !worker && path === inbox && (
        third?.type === "Identifier" && third.name === "opened" ||
        directAddedProjectPlacement(source, call)
      )
    ) {
      continue;
    }
    if (
      path === inboxTasks && third?.type === "BooleanLiteral" &&
      (!third.value ||
        guardedBy(source, call, (n) => source.name(n) === "p.explicit") ||
        directTaskReopenValid(source, call))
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
  if (worker) {
    for (const call of source.calls("writeSessionOpened")) {
      if (call !== owned) {
        errors.push("writeSessionOpened outside the owned Open transaction");
      }
    }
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
  const sources = await productionSources();
  const worker = sources.get(durableWorker);
  const workerMode = worker !== undefined;
  const sharedText = sources.get(seenWrites);
  const shared = sharedText === undefined
    ? undefined
    : new Source(sharedText, seenWrites);
  if (worker !== undefined) {
    assert(sources.has(inboxCommands), "missing inbox completion registry");
    assert(
      workerCallsInboxRegistry(new Source(worker, durableWorker)),
      "the writer worker must install the inbox completion registry",
    );
  }
  const candidates = [...sources].filter(([path, text]) =>
    !path.endsWith(".css") &&
    (/setOpened|writeSessionOpened|sessions\.opened|tasks\.open|inboxCompletionRegistry/
      .test(
        text,
      ) ||
      workerMode && [inbox, inboxCommands, inboxTasks].includes(path)) &&
    path !== "packages/ui/components/DialogHost.tsx"
  );
  for (const [path, text] of candidates) {
    assertEquals(
      writerViolations(new Source(text, path), workerMode, shared),
      [],
      path,
    );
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

Deno.test("D85/D103 rejects a serving-thread Open transaction even with a named worker branch", function rejectsServingThreadOpen() {
  const serving = `
    import { localWrite } from "../requests/policies.ts";
    rpc.register("sessions.opened", {
      execution: { durable: "sessions.opened" },
      params: (p) => {
        if (typeof p.opened !== "boolean") throw new Error("Expected boolean");
        return { sessionID: p.sessionID, opened: p.opened };
      },
      handler: async (ctx, { sessionID, opened }) => {
        if (ctx.execution?.localCommand) {
          return (await ctx.execution.localCommand({
            name: "sessions.opened", input: { sessionID, opened },
          })).value;
        }
        return localWrite(ctx, (tx) => {
          s.seen.setOpened(principal, sessionID, opened, tx);
          return opened;
        }, openedReceipt);
      },
    });`;
  assertEquals(writerViolations(new Source(serving, inbox), true), []);
  const direct = serving.replace(
    "if (ctx.execution?.localCommand) {",
    `s.seen.db.write((tx) => {
          s.seen.setOpened(principal, sessionID, opened, tx);
        });
        if (ctx.execution?.localCommand) {`,
  );
  assertEquals(writerViolations(new Source(direct, inbox), true), [
    "setOpened outside explicit Open, Close or creation",
  ]);
  for (
    const [before, after] of [
      ['durable: "sessions.opened"', 'durable: "sessions.seen"'],
      ['name: "sessions.opened"', 'name: "sessions.seen"'],
      ['typeof p.opened !== "boolean"', 'typeof p.opened !== "string"'],
      ["input: { sessionID, opened }", "input: { sessionID, opened: true }"],
      [
        "if (ctx.execution?.localCommand)",
        "if (other.execution?.localCommand)",
      ],
    ]
  ) {
    const source = new Source(serving.replace(before, after), inbox);
    assert(writerViolations(source, true).length > 0, after);
  }
});

Deno.test("D85/D103 worker Open requires the exact command input and transaction scope", function requiresWorkerScope() {
  const worker = `
    import { completeLocalTransaction } from "../requests/local-completion.ts";
    export function inboxCompletionRegistry(tasks, seen, requests) {
      function complete(method, input, tx, effect, receipt) {
        return completeLocalTransaction(tx, effect, receipt.encode, receipt.validate, finish);
      }
      return {
        "sessions.opened": function completeSessionOpened(input, tx) {
          return {
            ...complete("sessions.opened", input, tx, (scope) => {
              seen.setOpened(input.key.principal, input.sessionID, input.opened, scope);
              return input.opened;
            }, openedReceipt),
            openedSession: input.sessionID,
          };
        },
      };
    }`;
  assertEquals(writerViolations(new Source(worker, inboxCommands), true), []);
  for (
    const [before, after] of [
      ['"sessions.opened":', '"sessions.seen":'],
      ['complete("sessions.opened"', 'complete("sessions.seen"'],
      ["input.opened, scope", "true, scope"],
      ["input.opened, scope", "input.opened, tx"],
      ["completeLocalTransaction(tx,", "completeLocalTransaction(other, "],
    ]
  ) {
    const source = new Source(worker.replace(before, after), inboxCommands);
    assert(writerViolations(source, true).length > 0, after);
  }
});

Deno.test("D85/D103 shared Open follows the returned completion and the real Seen writer", function requiresSharedWorkerScope() {
  const sharedWriter = `
    export function writeSessionOpened(tasks, seen, tx, { sessionID, opened }, user) {
      seen.setOpened(user, sessionID, opened, tx);
      return opened;
    }`;
  const shared = new Source(sharedWriter, seenWrites);
  const worker = `
    import { completeLocalTransaction } from "../requests/local-completion.ts";
    import { writeSessionOpened } from "../features/inbox-seen-writes.ts";
    export function inboxCompletionRegistry(tasks, seen, requests) {
      function complete(method, input, tx, effect, receipt) {
        return completeLocalTransaction(tx, effect, receipt.encode, receipt.validate, finish);
      }
      return {
        "sessions.opened": function completeSessionOpened(input, tx) {
          const result = complete("sessions.opened", input, tx,
            (scope) => writeSessionOpened(tasks, seen, scope, input, input.key.principal),
            openedReceipt);
          return {
            ...result,
            ...(result.value === input.opened && { openedSession: input.sessionID }),
          };
        },
      };
    }`;
  assertEquals(writerViolations(shared, true), []);
  assertEquals(
    writerViolations(new Source(worker, inboxCommands), true, shared),
    [],
  );
  const aliased = worker.replace(
    "import { writeSessionOpened }",
    "import { writeSessionOpened as persistOpened }",
  ).replace(
    "(scope) => writeSessionOpened(tasks, seen, scope, input, input.key.principal)",
    "(scope) => { return persistOpened(tasks, seen, scope, input, input.key.principal); }",
  );
  assertEquals(
    writerViolations(new Source(aliased, inboxCommands), true, shared),
    [],
  );
  for (
    const [before, after] of [
      ['"sessions.opened":', '"sessions.seen":'],
      ['complete("sessions.opened"', 'complete("sessions.seen"'],
      [
        'complete("sessions.opened", input, tx',
        'complete("sessions.opened", other, tx',
      ],
      [
        'complete("sessions.opened", input, tx',
        'complete("sessions.opened", input, other',
      ],
      ["...result,", "...other,"],
      ["../features/inbox-seen-writes.ts", "../features/other-writes.ts"],
      [
        "import { writeSessionOpened }",
        "import { other as writeSessionOpened }",
      ],
      ["import { writeSessionOpened }", "import writeSessionOpened"],
      [
        "writeSessionOpened(tasks, seen, scope",
        "writeSessionOpened(other, seen, scope",
      ],
      [
        "writeSessionOpened(tasks, seen, scope",
        "writeSessionOpened(tasks, other, scope",
      ],
      ["seen, scope, input", "seen, tx, input"],
      [
        "scope, input, input.key.principal",
        "scope, other, input.key.principal",
      ],
      ["input.key.principal)", "other.key.principal)"],
      ["completeLocalTransaction(tx,", "completeLocalTransaction(other,"],
      [
        "completeLocalTransaction(tx, effect,",
        "completeLocalTransaction(tx, other,",
      ],
      [
        "(scope) => writeSessionOpened(tasks, seen, scope, input, input.key.principal)",
        "(scope) => { writeSessionOpened(tasks, seen, scope, input, input.key.principal); return true; }",
      ],
      [
        "(scope) => writeSessionOpened(tasks, seen, scope, input, input.key.principal)",
        "(scope) => { const writeSessionOpened = other; return writeSessionOpened(tasks, seen, scope, input, input.key.principal); }",
      ],
    ]
  ) {
    assert(
      writerViolations(
        new Source(worker.replace(before, after), inboxCommands),
        true,
        shared,
      ).length > 0,
      after,
    );
  }
  for (
    const [before, after] of [
      ["seen.setOpened", "other.setOpened"],
      ["setOpened(user,", "setOpened(other,"],
      ["user, sessionID,", "user, other,"],
      ["sessionID, opened, tx", "sessionID, true, tx"],
      ["sessionID, opened, tx", "sessionID, opened, other"],
      ["seen.setOpened(user, sessionID, opened, tx);", ""],
      [
        "seen.setOpened(user, sessionID, opened, tx);",
        "if (false) seen.setOpened(user, sessionID, opened, tx);",
      ],
      ["function writeSessionOpened(", "function other("],
    ]
  ) {
    const wrong = new Source(sharedWriter.replace(before, after), seenWrites);
    assert(
      writerViolations(new Source(worker, inboxCommands), true, wrong).length >
        0,
      after,
    );
  }
});

Deno.test("D85/D103 prepared fixture Open shares the worker writer without changing input or transaction", function requiresPreparedFixtureScope() {
  const shared = new Source(
    `
    export function writeSessionOpened(tasks, seen, tx, { sessionID, opened }, user) {
      seen.setOpened(user, sessionID, opened, tx);
      return opened;
    }`,
    seenWrites,
  );
  const serving = `
    import { localWrite } from "../requests/policies.ts";
    import { writeSessionOpened } from "./inbox-seen-writes.ts";
    class Fixture {
      async #prepareOpenedWrite(ctx, sessionID, opened) {
        const input = { sessionID, opened };
        input.proof = proof;
        return input;
      }
      register(rpc, s) {
        rpc.register("sessions.opened", {
          execution: { durable: "sessions.opened" },
          params: (p) => {
            if (typeof p.opened !== "boolean") throw new Error("Expected boolean");
            return { sessionID: p.sessionID, opened: p.opened };
          },
          handler: async (ctx, { sessionID, opened }) => {
            const principal = ctx.execution?.principal ?? user();
            const input = await this.#prepareOpenedWrite(ctx, sessionID, opened);
            if (ctx.execution?.localCommand) {
              return (await ctx.execution.localCommand({
                name: "sessions.opened", input,
              })).value;
            }
            return localWrite(ctx, (tx) => {
              const result = writeSessionOpened(s.tasks, s.seen, tx, input, principal);
              return result;
            }, openedReceipt);
          },
        });
      }
    }`;
  assertEquals(
    writerViolations(new Source(serving, inbox), true, shared),
    [],
  );
  for (
    const [before, after] of [
      [
        "#prepareOpenedWrite(ctx, sessionID, opened);",
        "#prepareOpenedWrite(ctx, sessionID, true);",
      ],
      [
        "#prepareOpenedWrite(ctx, sessionID, opened);",
        "#prepareOpenedWrite(other, sessionID, opened);",
      ],
      [
        "#prepareOpenedWrite(ctx, sessionID, opened);",
        "#prepareOpenedWrite(ctx, other, opened);",
      ],
      [
        "const input = { sessionID, opened };",
        "const input = { sessionID, opened: true };",
      ],
      ["input.proof = proof;", "input.opened = true;"],
      ["input.proof = proof;", "input.sessionID = other;"],
      ["./inbox-seen-writes.ts", "./other-writes.ts"],
      ["s.tasks, s.seen, tx", "other.tasks, s.seen, tx"],
      ["s.tasks, s.seen, tx", "s.tasks, other.seen, tx"],
      ["s.seen, tx, input", "s.seen, other, input"],
      ["tx, input, principal", "tx, other, principal"],
      ["return result;", "return opened;"],
    ]
  ) {
    assert(
      writerViolations(
        new Source(serving.replace(before, after), inbox),
        true,
        shared,
      ).length > 0,
      after,
    );
  }
});
