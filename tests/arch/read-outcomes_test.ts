// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { call, member, ViewSource } from "./state-lint-source.ts";
import { literal, nodes, property, type t } from "./syntax.ts";

const owners = [
  "approvals",
  "inline-images",
  "server-session-rows",
  "session-lists",
  "task-images",
  "terminals",
  "transcript",
];
const views = [
  "components/ImageThumbnail",
  "components/Palette",
  "components/PermissionActivity",
  "components/ProjectInbox",
  "components/ProjectSessions",
  "components/RightPanel",
  "components/Sidebar",
  "components/TaskImages",
  "components/Timeline",
  "components/TranscriptGap",
  "components/View",
  "features/approvals",
  "features/images",
  "features/sessions",
  "features/terminal/Terminal",
];

function logOnly(body: t.Node): boolean {
  if (body.type === "BlockStatement") {
    return body.body.length > 0 && body.body.every(logOnly);
  }
  if (body.type === "IfStatement") {
    return logOnly(body.consequent) &&
      (!body.alternate || logOnly(body.alternate));
  }
  if (body.type === "ExpressionStatement") return logOnly(body.expression);
  if (body.type === "ReturnStatement" && body.argument) {
    return logOnly(body.argument);
  }
  return call(body) && member(body.callee) &&
    property(body.callee.object) === "console" &&
    /^(?:debug|error|info|log|warn)$/.test(property(body.callee) ?? "");
}

function swallowedReads(s: ViewSource): string[] {
  return s.all.flatMap((n) => {
    if (n.type === "CatchClause") {
      const parent = s.parent.get(n);
      // Synchronous projection diagnostics are not read acquisitions.
      if (
        parent?.type !== "TryStatement" ||
        ![...nodes(parent.block)].some((n) => n.type === "AwaitExpression")
      ) return [];
      return logOnly(n.body) ? ["read rejection only logged"] : [];
    }
    if (!call(n) || !member(n.callee) || property(n.callee) !== "catch") {
      return [];
    }
    const fn = s.localFunction(n.arguments[0]);
    return (fn?.type === "ArrowFunctionExpression" ||
        fn?.type === "FunctionExpression" ||
        fn?.type === "FunctionDeclaration") && logOnly(fn.body)
      ? ["read rejection only logged"]
      : [];
  });
}

const emptyCopy =
  /^(?:No (?:available views|images|matching commands|matching sessions|prompts yet|sessions yet|terminals in this session)|(?:Open|Choose) a (?:task|session|project) to |Permission replies will appear|Add a project to get started)/i;
function paneOutcomes(s: ViewSource): string[] {
  const insidePane = (n: t.Node) => {
    for (let up = s.parent.get(n); up; up = s.parent.get(up)) {
      if (up.type !== "JSXElement") continue;
      const origin = s.importOrigin(up.openingElement.name);
      if (
        origin?.module === "packages/ui/components/PaneState.tsx" &&
        origin.name === "default"
      ) {
        return true;
      }
    }
    return false;
  };
  const guards = (n: t.Node) => {
    const result: t.Node[] = [];
    for (let up = s.parent.get(n); up; up = s.parent.get(up)) {
      if (up.type === "JSXElement") {
        const when = s.jsxValue(up.openingElement, "when");
        if (when) result.push(when);
      } else if (up.type === "ConditionalExpression") result.push(up.test);
      else if (up.type === "LogicalExpression" && up.operator === "&&") {
        result.push(up.left);
      } else if (up.type === "ReturnStatement") break;
    }
    return result;
  };
  return s.all.flatMap((n) => {
    if (n.type === "JSXOpeningElement" && property(n.name) === "EmptyState") {
      return ["use PaneState instead of a parallel empty renderer"];
    }
    // Attributes on PaneState are already owned by the component itself.
    const copy = n.type === "JSXText" ? n.value.trim() : literal(n);
    if (!copy || !emptyCopy.test(copy)) return [];
    const scope = s.parent.get(n);
    if (
      scope?.type !== "JSXAttribute" && scope?.type !== "JSXElement" &&
      scope?.type !== "ConditionalExpression"
    ) return [];
    const failures: string[] = [];
    if (!insidePane(n)) failures.push("empty pane bypasses PaneState");
    if (
      guards(n).some((guard) =>
        [...nodes(guard)].some((part) =>
          part.type === "UnaryExpression" && part.operator === "!" &&
          /(?:value|data|entries|items|rows)(?:\?*\.length)?$/.test(
            s.text.slice(part.argument.start!, part.argument.end!),
          )
        )
      ) && !s.path.endsWith("/Palette.tsx")
    ) failures.push("empty derived from absent data instead of a read verdict");
    return failures;
  });
}

function viewRetries(s: ViewSource): string[] {
  return s.all.flatMap((n) => {
    if (n.type !== "ObjectExpression") return [];
    const fields = new Map(
      n.properties.flatMap((field) =>
        field.type === "ObjectProperty"
          ? [[s.patternProperty(field), field.value] as const]
          : []
      ),
    );
    const label = fields.get("label");
    if (
      !(label &&
        [...nodes(label)].some((n) => /^Retry\b/.test(literal(n) ?? "")))
    ) return [];
    const run = s.ref(fields.get("run"));
    const published = (value: t.Node | undefined) => {
      const ref = s.ref(value);
      return !!ref?.keys.some((key) =>
        /^(?:retry|retryMutation|cause|action)$/.test(key)
      );
    };
    // Gap rows use the adjacent Load action only for their idle state.
    if (
      published(fields.get("run")) ||
      run?.node.type === "LogicalExpression" && run.node.operator === "??" &&
        published(run.node.left)
    ) return [];
    return ["Retry must forward the failed operation's published action"];
  });
}

const source = (name: string, code: string) =>
  new ViewSource(name, code, new Map());
Deno.test("D85 rejects logging away a read, inferring empty and rebinding Retry", () => {
  assertEquals(
    swallowedReads(source(
      "owner.ts",
      `
    load().catch(cause => { if (!aborted) console.warn(cause); });
    try { await rpc.call('terminal.list', target); } catch (cause) { console.error(cause); }
    try { replay(events); } catch (cause) { console.warn(cause); } reload();
    load().catch(cause => publish({ tag: 'failed', cause }));
  `,
    )),
    ["read rejection only logged", "read rejection only logged"],
  );
  const path = "packages/ui/components/List.tsx";
  assertEquals(
    paneOutcomes(source(
      path,
      `
    import State from './PaneState.tsx';
    const list = <Show when={!props.value}><p>No sessions yet.</p></Show>;
    const owned = <Show when={props.read.tag === 'empty'}><State message="No sessions yet." /></Show>;
  `,
    )),
    [
      "empty pane bypasses PaneState",
      "empty derived from absent data instead of a read verdict",
    ],
  );
  assertEquals(
    viewRetries(source(
      path,
      `
    const wrong = { label: 'Retry messages', run: () => refresh() };
    const exact = { label: 'Retry messages', run: props.read.cause.action.run };
  `,
    )),
    ["Retry must forward the failed operation's published action"],
  );
});

Deno.test("D85 packet 4 read and pane boundaries use owner outcomes", async () => {
  const findings: string[] = [];
  for (const name of owners) {
    const path = `packages/client/${name}.ts`;
    findings.push(
      ...swallowedReads(source(path, await Deno.readTextFile(path))).map((
        error,
      ) => `${path}: ${error}`),
    );
  }
  for (const name of views) {
    const path = `packages/ui/${name}.tsx`;
    const view = source(path, await Deno.readTextFile(path));
    findings.push(
      ...[...paneOutcomes(view), ...viewRetries(view)].map((error) =>
        `${path}: ${error}`
      ),
    );
  }
  assertEquals(findings, []);
});
