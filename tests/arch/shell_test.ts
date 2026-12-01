// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { nodes, property, type t } from "./syntax.ts";
import { shellPolicyErrors } from "./shell-policy.ts";
import { layoutBypasses, shellBypasses } from "./bypasses.ts";
layoutBypasses(layoutOwnerErrors);
shellBypasses((source) =>
  errors("packages/client/nested/duplicate.ts", source)
);
const root = new URL("../../", import.meta.url);
export function errors(path: string, source: string): string[] {
  return shellPolicyErrors(path, source);
}
export function layoutOwnerErrors(source: string): string[] {
  const parsed = new Source(source);
  const registrations = parsed.calls("register").filter((call) =>
    parsed.string(call.arguments[0]) === "layout.patch"
  );
  if (registrations.length !== 1) {
    return ["layout requires one registered handler"];
  }
  const options = parsed.value(registrations[0].arguments[1]);
  const field = options?.type === "ObjectExpression"
    ? options.properties.find((p) =>
      p.type === "ObjectProperty" && property(p.key) === "handler"
    )
    : undefined;
  const handler = field?.type === "ObjectProperty"
    ? parsed.value(field.value)
    : undefined;
  const error = ["layout handler merges and saves the authoritative value"];
  if (
    handler?.type !== "ArrowFunctionExpression" &&
    handler?.type !== "FunctionExpression"
  ) return error;
  if (
    handler.async ||
    [...nodes(handler.body)].some((node) => node.type === "AwaitExpression")
  ) return error;
  const patch = handler.params[1];
  const output = (fn: t.ArrowFunctionExpression | t.FunctionExpression) => {
    const values = fn.body.type === "BlockStatement"
      ? fn.body.body.flatMap((node) =>
        node.type === "ReturnStatement" && node.argument && parsed.live(node)
          ? [node.argument]
          : []
      )
      : [fn.body];
    return values.length === 1 ? parsed.value(values[0]) : undefined;
  };
  let writer = handler;
  let call = output(handler);
  if (call?.type === "CallExpression") {
    const helper = parsed.imported(call.callee);
    if (
      helper?.module === "../requests/policies.ts" &&
      helper.name === "localWrite"
    ) {
      const context = parsed.access(handler.params[0]);
      const forwarded = parsed.access(call.arguments[0]);
      const run = parsed.value(call.arguments[1]);
      if (
        !context || context.fields.length || !forwarded ||
        forwarded.fields.length ||
        context.binding !== forwarded.binding || call.arguments.length !== 3 ||
        (run?.type !== "ArrowFunctionExpression" &&
          run?.type !== "FunctionExpression") ||
        run.async || [...nodes(run.body)].some((node) =>
          node.type === "AwaitExpression"
        )
      ) return error;
      writer = run;
      const scope = parsed.access(run.params[0]);
      call = output(run);
      if (
        !scope || scope.fields.length || call?.type !== "CallExpression"
      ) return error;
      const joined = parsed.access(call.arguments[2]);
      if (
        !joined || joined.fields.length || joined.binding !== scope.binding
      ) return error;
    }
  }
  if (
    call?.type !== "CallExpression" ||
    parsed.string(call.arguments[0]) !== "shellLayout"
  ) return error;
  const saved = parsed.access(call.callee);
  const registration = parsed.access(registrations[0].callee);
  const owner = parsed.function(registrations[0]);
  const parameters = owner && "params" in owner
    ? owner.params.map((param) => parsed.access(param))
    : [];
  const injected = (access: ReturnType<Source["access"]>) =>
    access &&
    parameters.some((param) =>
      param && !param.fields.length && param.binding === access.binding
    );
  if (
    !saved || saved.fields.length !== 1 || saved.fields[0] !== "set" ||
    !registration || registration.fields.length !== 1 ||
    registration.fields[0] !== "register" || !injected(saved) ||
    !injected(registration) || saved.binding === registration.binding
  ) return error;
  const value = parsed.value(call.arguments[1]);
  if (
    value?.type !== "ObjectExpression" || value.properties.length !== 2 ||
    value.properties.some((p) => p.type !== "SpreadElement")
  ) return error;
  const [current, intent] = value.properties;
  if (current.type !== "SpreadElement" || intent.type !== "SpreadElement") {
    return error;
  }
  const latest = parsed.value(current.argument);
  if (
    latest?.type !== "MemberExpression" ||
    (latest.computed
        ? parsed.string(latest.property)
        : property(latest.property)) !==
      "shellLayout"
  ) return error;
  const read = parsed.value(latest.object);
  if (
    read?.type !== "CallExpression" || read.arguments.length ||
    parsed.function(read) !== writer
  ) return error;
  const getter = parsed.access(read.callee);
  const fields = parsed.access(intent.argument);
  const input = parsed.access(patch);
  return getter?.binding === saved.binding && getter.fields.length === 1 &&
      getter.fields[0] === "get" && fields && input &&
      !fields.fields.length && !input.fields.length &&
      fields.binding === input.binding
    ? []
    : error;
}
Deno.test("composer and tool hosts remain open while client owns browser drafts", async () => {
  for (
    const path of [
      "packages/ui/components/ComposerTakeovers.tsx",
      "packages/ui/components/tools/ToolFrame.tsx",
      "packages/ui/components/Message.tsx",
      "packages/ui/components/work-log.ts",
      "packages/ui/components/prompt/model.ts",
      "packages/ui/shell/Shell.tsx",
    ]
  ) {
    assertEquals(
      errors(path, await Deno.readTextFile(new URL(path, root))),
      [],
      path,
    );
  }
  for (
    const [path, source] of [
      [
        "packages/ui/components/ComposerTakeovers.tsx",
        "session.permissions().length || session.questions().length",
      ],
      ["packages/ui/components/tools/ToolFrame.tsx", 'call.tool === "edit"'],
      ["packages/ui/components/Message.tsx", 'part.kind === "tool"'],
      [
        "packages/ui/components/prompt/model.ts",
        "interface Draft { input: string }",
      ],
      ["packages/ui/shell/Shell.tsx", "new Map<string, Draft>()"],
      [
        "packages/ui/components/Message.tsx",
        "fallback={renderParts(group().parts)}",
      ],
      [
        "packages/ui/components/Message.tsx",
        "function replyMessages(messages) {}",
      ],
    ]
  ) assert(errors(path, source).length > 0, source);
});
Deno.test("shell registries stay open, implementation-free and feature ports replace per-feature prompt wiring", async () => {
  for (
    const path of [
      "packages/ui/registries/shell.ts",
      "packages/ui/registries/prompt.ts",
      "packages/ui/shell/Shell.tsx",
      "packages/ui/components/RightPanel.tsx",
      "web/src/ui/App.tsx",
    ]
  ) {
    assertEquals(
      errors(path, await Deno.readTextFile(new URL(path, root))),
      [],
      path,
    );
  }
  for (
    const [path, source] of [
      [
        "packages/ui/registries/shell.ts",
        'import Palette from "../components/Palette.tsx";',
      ],
      ["packages/ui/registries/prompt.ts", "onMentions(): void;"],
      ["packages/ui/registries/prompt.ts", "shellEnabled?: boolean;"],
      ["packages/ui/shell/Shell.tsx", "const feature = <PermissionDock />;"],
      ["web/src/ui/App.tsx", "const state = createSignal(false);"],
      [
        "packages/ui/components/RightPanel.tsx",
        'import ProjectSessions from "./ProjectSessions.tsx";',
      ],
      ["packages/ui/components/RightPanel.tsx", 'const view = "sessions";'],
    ]
  ) assert(errors(path, source).length > 0, source);
  const session = await Deno.readTextFile(
    new URL("packages/ui/registries/session.tsx", root),
  );
  assert(session.includes('rpc: InboxRpc["call"]'));
  assert(session.includes("supports(capability: CapabilityName)"));
  const features = await Deno.readTextFile(
    new URL("web/src/features.ts", root),
  );
  for (
    const owner of [
      "registerPermissionTakeover",
      "registerQuestionTakeover",
      "registerCommandDialogs",
      "registerProjectDialogs",
      "registerEditorDialog",
      "registerSessionsPanel",
    ]
  ) assert(features.includes(owner));
});

Deno.test("tab commands own readiness and the shell injects current inputs and authoritative metadata", async () => {
  for (
    const path of [
      "packages/client/tabs.ts",
      "packages/client/inbox.ts",
      "packages/client/server-resources.ts",
      "packages/ui/shell/Shell.tsx",
    ]
  ) {
    assertEquals(
      errors(path, await Deno.readTextFile(new URL(path, root))),
      [],
      path,
    );
  }
  for (
    const [path, source] of [
      [
        "packages/client/tabs.ts",
        "interface Tabs { promote: (session: IndexEntry) => Promise<TaskRecord>; }",
      ],
      [
        "packages/client/inbox.ts",
        "interface Inbox { promote(session: IndexEntry): Promise<TaskRecord>; }",
      ],
      [
        "packages/client/server-resources.ts",
        "createTabs(inbox(p.sidecarId).promote, solidState);",
      ],
    ]
  ) assert(errors(path, source).length > 0, source);
});

Deno.test("layout controls send field intents to the authoritative persistence owner", async () => {
  for (
    const path of [
      "packages/ui/shell/Shell.tsx",
      "packages/ui/components/ProjectInbox.tsx",
      "packages/ui/components/RightPanel.tsx",
    ]
  ) {
    assertEquals(
      errors(path, await Deno.readTextFile(new URL(path, root))),
      [],
    );
    for (
      const source of [
        "save({ ...layout(), leftWidth: next });",
        'rpc.call("prefs.set", { key: "shellLayout", value });',
        'onLayout(layout: Preferences["shellLayout"]): Promise<void>;',
      ]
    ) assert(errors(path, source).length > 0, source);
  }
  const shell = await Deno.readTextFile(
    new URL("packages/client/server-resources.ts", root),
  );
  assertMatch(
    shell,
    /\brpc\.call\(\s*"layout\.patch",\s*patch,\s*\{\s*intent,/,
  );
  const owner = await Deno.readTextFile(
    new URL("core/features/layout.ts", root),
  );
  assertEquals(layoutOwnerErrors(owner), []);
  assert(!/\basync\b|\bawait\b/.test(owner.replace(/\/\/[^\n]*/g, "")));
});

Deno.test("shell feature ports observe advertised state rather than transport-private capability checks", async () => {
  const path = "packages/ui/shell/Shell.tsx";
  assertEquals(errors(path, await Deno.readTextFile(new URL(path, root))), []);
  for (
    const source of [
      "supports: (capability) => connection.supports(capability)",
      "supports: (capability) => sidecars.connection(id).supports(capability)",
    ]
  ) assert(errors(path, source).length > 0, source);
});

Deno.test("shell delegates server resources to one framework-free owner", async () => {
  const shell = "packages/ui/shell/Shell.tsx";
  assertEquals(
    errors(shell, await Deno.readTextFile(new URL(shell, root))),
    [],
  );
  for (
    const source of [
      "createInbox(rpc)",
      "createApprovals(rpc)",
      "createTabs(promote)",
      "const inboxes = cache",
      "const approvalModels = cache",
      "const tabModels = cache",
      "inboxProjects(entries)",
      'rpc.call("layout.patch", patch)',
      'rpc.call("projects.inactive", input)',
      'rpc.call("prefs.set", input)',
      "function createServerResources(options) {}",
    ]
  ) assert(errors(shell, source).length > 0, source);
  assertEquals(errors(shell, 'commands.run("prefs.set", input)'), []);
  assert(
    errors(
      "packages/client/duplicate.ts",
      "function createServerResources(options) {}",
    ).length > 0,
  );
  for (const [path, source] of await productionSources()) {
    if (!path.endsWith(".css")) assertEquals(errors(path, source), [], path);
  }
});

Deno.test("shell delegates session operations and ports without private capability or RPC bypasses", async () => {
  for (
    const path of [
      "packages/ui/shell/Shell.tsx",
      "packages/ui/shell/session-ports.ts",
    ]
  ) {
    assertEquals(
      errors(path, await Deno.readTextFile(new URL(path, root))),
      [],
      path,
    );
  }
  for (
    const source of [
      "createSessionSubmission(options)",
      "sessionAncestors(id)",
      'rpc.call("session.prompt", p)',
      'rpc.call("session.abort", p)',
      'rpc.call("history.attachment", p)',
      "inbox.tasks.find(predicate)",
      "inbox.tasks.some(predicate)",
      "function sessionPorts() {}",
      "const sessionPorts = factory",
      "function createSessionActions(o) {}",
      "function directoryFor(t) {}",
    ]
  ) {
    assert(errors("packages/ui/shell/Shell.tsx", source).length > 0, source);
  }
  for (
    const path of [
      "packages/ui/shell/session-ports.ts",
      "packages/ui/state/shell.ts",
    ]
  ) {
    for (
      const source of [
        'connection.rpc.call("models.list", p)',
        "new Map<string, unknown>()",
        "connection.supports(capability)",
      ]
    ) {
      assert(errors(path, source).length > 0, source);
    }
  }
  assert(
    errors(
      "packages/client/duplicate.ts",
      "function createSessionActions(o) {}",
    ).length > 0,
  );
});

Deno.test("shell binds guarded navigation without browser policy, transactions or caches", async () => {
  for (
    const path of ["packages/ui/shell/Shell.tsx", "packages/ui/state/shell.ts"]
  ) {
    assertEquals(
      errors(path, await Deno.readTextFile(new URL(path, root))),
      [],
      path,
    );
  }
  for (
    const source of [
      'connection.rpc.call("session.create", input)',
      "new Map<string, boolean>()",
      "createTaskActions(rpc, path)",
      "createNavigation(options)",
      "route(hash)",
      "projectRoute(hash)",
      "hashFor(target)",
      "projectHash(project)",
      "globalThis.confirm(message)",
      "navigationRevision++",
      "document.hasFocus()",
      "function applyRoute(hash) {}",
      "function discardDraft() {}",
      "function createInputGuard(o) {}",
      "function createShellNavigation(o) {}",
    ]
  ) {
    assert(errors("packages/ui/shell/Shell.tsx", source).length > 0, source);
  }
  for (const name of ["createInputGuard", "createShellNavigation"]) {
    assert(
      errors("packages/client/duplicate.ts", `function ${name}(o) {}`).length >
        0,
    );
  }
});

Deno.test("A12 layout contract accepts renamed parameters, const aliases and comments", () => {
  assertEquals(
    layoutOwnerErrors(`
    export function install(dispatch, preferences) {
      const bus = dispatch, store = preferences;
      bus.register("layout.patch", {
        handler: (_context, fields) => {
          const latest = store.get().shellLayout;
          // The registered handler owns the authoritative merge.
          const merged = { ...latest, ...fields };
          return store.set("shellLayout", merged);
        }
      });
    }
  `),
    [],
  );
});

Deno.test("layout ownership follows the synchronous atomic-write callback and its exact scope", () => {
  const source = (
    handler: string,
    imports = 'import { localWrite as commit } from "../requests/policies.ts";',
  ) => `
    ${imports}
    export function register(rpc, prefs) {
      const receipt = codec;
      rpc.register("layout.patch", { handler: ${handler} });
    }
  `;
  assertEquals(
    layoutOwnerErrors(source(`(context, fields) => commit(context,
    scope => prefs.set("shellLayout", { ...prefs.get().shellLayout, ...fields }, scope), receipt)`)),
    [],
  );
  for (
    const handler of [
      '(context, fields) => commit(other, scope => prefs.set("shellLayout", { ...prefs.get().shellLayout, ...fields }, scope), receipt)',
      '(context, fields) => commit(context, async scope => prefs.set("shellLayout", { ...prefs.get().shellLayout, ...fields }, scope), receipt)',
      '(context, fields) => commit(context, scope => prefs.set("shellLayout", { ...prefs.get().shellLayout, ...fields }), receipt)',
      '(context, fields) => commit(context, scope => prefs.set("shellLayout", { ...prefs.get().shellLayout, ...fields }, otherScope), receipt)',
      '(context, fields) => { const cached = prefs.get().shellLayout; return commit(context, scope => prefs.set("shellLayout", { ...cached, ...fields }, scope), receipt); }',
      '(context, fields) => commit(context, scope => prefs.set("shellLayout", fields, scope), receipt)',
    ]
  ) assert(layoutOwnerErrors(source(handler)).length > 0, handler);
  const body =
    '(context, fields) => commit(context, scope => prefs.set("shellLayout", { ...prefs.get().shellLayout, ...fields }, scope), receipt)';
  for (
    const imports of [
      'import { localWrite as commit } from "./impostor.ts";',
      "function commit(context, run) { return run(fakeScope); }",
    ]
  ) assert(layoutOwnerErrors(source(body, imports)).length > 0, imports);
});

for (
  const [name, handler] of [
    [
      "uninvoked nested return",
      '(_, patch) => { function unused() { return prefs.set("shellLayout", { ...prefs.get().shellLayout, ...patch }); } }',
    ],
    [
      "handler-local store impostor",
      '(_, patch) => { const prefs = other; return prefs.set("shellLayout", { ...prefs.get().shellLayout, ...patch }); }',
    ],
    [
      "conditional-only return",
      '(_, patch) => { if (flag) return prefs.set("shellLayout", { ...prefs.get().shellLayout, ...patch }); }',
    ],
  ]
) {
  Deno.test(`B8 layout ownership rejects ${name}`, () => {
    assert(
      layoutOwnerErrors(`
      export function register(rpc, prefs) {
        rpc.register("layout.patch", { handler: ${handler} });
      }
    `).length > 0,
      `Bypass accepted: ${name}`,
    );
  });
}
