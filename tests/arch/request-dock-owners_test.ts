// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { property } from "./syntax.ts";

function requestDockErrors(path: string, text: string): string[] {
  const source = new Source(text, path);
  const errors = new Set<string>();
  for (const node of source.all) {
    if (
      node.type === "ImportDeclaration" &&
      /(?:^|\/)registries\/session(?:\.tsx?)?$/.test(node.source.value)
    ) errors.add("session port");
    if (node.type === "Identifier" && node.name === "RequestLifetimes") {
      errors.add("request owner");
    }
    if (
      (node.type === "CallExpression" ||
        node.type === "OptionalCallExpression") &&
      /^create(?:QuestionForm|Form)$/.test(
        source.imported(node.callee)?.name ?? "",
      )
    ) errors.add("form owner");
    if (
      node.type === "VariableDeclarator" && node.id.type === "ArrayPattern" &&
      node.init?.type === "CallExpression" &&
      source.imported(node.init.callee)?.name === "createSignal" &&
      node.id.elements.some((part) =>
        part && /^(?:is|set)?(?:pending|sending|submitting)$/i.test(
          property(part) ?? "",
        )
      )
    ) errors.add("local pending state");
  }
  return [...errors];
}

function requestRpcErrors(files: Map<string, string>): string[] {
  const errors: string[] = [];
  for (const [path, text] of files) {
    if (
      !/^(?:packages\/(?:client|ui)\/|web\/src\/).+\.tsx?$/.test(path) ||
      path === "packages/client/request-lifetime.ts"
    ) continue;
    const source = new Source(text, path);
    for (const name of ["call", "rpc", "operation"]) {
      if (
        source.calls(name).some((call) =>
          /^(?:question\.(?:reply|reject)|permission\.reply|form\.(?:reply|cancel))$/
            .test(
              source.string(call.arguments[0]) ?? "",
            )
        )
      ) errors.push(path);
    }
  }
  return errors;
}

Deno.test("D85 request dock leaves receive request data and actions from their coordinator", async function requestDockOwnership() {
  const violations: string[] = [];
  for (
    const name of [
      "QuestionDock",
      "PermissionDock",
      "FormDock",
      "CollapsedTakeover",
      "RequestDismiss",
    ]
  ) {
    const path = `packages/ui/components/${name}.tsx`;
    for (
      const problem of requestDockErrors(path, await Deno.readTextFile(path))
    ) {
      violations.push(`${path}: ${problem}`);
    }
  }
  assertEquals(violations, []);
});

Deno.test("D85 request dock guard accepts passed status and rejects local request ownership", function dockOwnershipFixtures() {
  assertEquals(
    requestDockErrors(
      "Dock.tsx",
      `
      import { createSignal } from "solid-js";
      function Dock(props: { pending: boolean; answer(): void }) {
        const [menu, setMenu] = createSignal(false);
        return <button disabled={props.pending} onClick={props.answer} />;
      }
    `,
    ),
    [],
  );
  assertEquals(
    requestDockErrors(
      "Dock.tsx",
      `
      import { useSessionPorts as currentSession } from "../registries/session.tsx";
      import { createQuestionForm as form } from "@otk/client";
      import { createSignal as signal } from "solid-js";
      function Dock(owner: import("@otk/client").RequestLifetimes) {
        const [sending, setSending] = signal(false);
        return form(currentSession().questions()[0]);
      }
    `,
    ),
    ["session port", "request owner", "local pending state", "form owner"],
  );
});

Deno.test("D85 request mutations use the request lifetime transport boundary", async function requestDispatchOwnership() {
  assertEquals(requestRpcErrors(await productionSources()), []);
});

Deno.test("D85 request dispatch guard accepts intent dispatch and rejects direct RPC", function requestDispatchFixtures() {
  const path = "packages/ui/components/Other.tsx";
  assertEquals(
    requestRpcErrors(
      new Map([[
        path,
        `
      requests.dispatch({ kind: "form", requestID, answer }, rpc);
      commands.run("question.reply", input);
    `,
      ]]),
    ),
    [],
  );
  for (
    const method of [
      "form.reply",
      "form.cancel",
      "question.reply",
      "question.reject",
      "permission.reply",
    ]
  ) {
    assertEquals(
      requestRpcErrors(
        new Map([[path, `rpc.call(${JSON.stringify(method)}, input)`]]),
      ),
      [path],
    );
  }
});
