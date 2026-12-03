// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";
import { literal, property } from "./syntax.ts";

const components = "packages/ui/components/";
const line = `${components}ReplyRunStatus.tsx`;
const message = `${components}Message.tsx`;
const session = `${components}SessionView.tsx`;

/** D85: Views forward the verdict, never synthesize one from native evidence. */
function runStatusViolations(path: string, code: string): string[] {
  if (!path.endsWith(".tsx")) return [];
  const source = new Source(code, path), errors: string[] = [];
  for (const node of source.all) {
    if (
      node.type === "CallExpression" || node.type === "OptionalCallExpression"
    ) {
      const name = source.name(node.callee)?.split(".").at(-1);
      if (name === "replyErrorFeedback" || name === "isRunAttemptRecord") {
        errors.push(
          "read run status instead of interpreting step or retry evidence",
        );
      }
      if (name === "runStatusFeedback" && path !== line) {
        errors.push("only ReplyRunStatus renders the run verdict");
      }
    }
    if (
      node.type === "JSXOpeningElement" &&
      source.imported(node.name)?.module.endsWith("/ReplyRunStatus.tsx") &&
      path !== message
    ) errors.push("mount ReplyRunStatus only in the reply footer");
    if (
      node.type === "MemberExpression" ||
      node.type === "OptionalMemberExpression"
    ) {
      const field = node.computed
        ? source.string(node.property)
        : property(node.property);
      const base = source.name(node.object) ?? "";
      if (
        field === "runAttempt" || field === "retryEvidence" ||
        field === "error" &&
          /(?:^|\.)(?:assistant|message|step|retry|reply)$/i.test(base)
      ) {
        errors.push("step and retry evidence do not decide failure in a view");
      }
      if (field === "runStatus" && path !== message && path !== session) {
        errors.push(
          "views pass run status to the reply footer without interpreting it",
        );
      }
      if (/(?:^|\.)runStatus$/.test(base) && field !== "state") {
        errors.push("run verdict copy is owned by ReplyRunStatus");
      }
    }
    const text = node.type === "TemplateElement"
      ? node.value.cooked
      : node.type === "JSXText"
      ? node.value
      : node.type === "StringLiteral"
      ? literal(node)
      : undefined;
    if (
      text &&
      /^\s*(?:Failed:|Retrying \(attempt|Running session failed)/i.test(text)
    ) {
      errors.push("views cannot author a second verdict label");
    }
  }
  return errors;
}

Deno.test("D85: 2.229 run verdicts have a single reply-footer renderer", async () => {
  const violations = [...await uiSources()].flatMap(([path, code]) =>
    runStatusViolations(path, code).map((reason) => `${path}: ${reason}`)
  );
  assertEquals(violations, []);
});

Deno.test("D85 rejects verdict copies, retry classification and legacy step-as-run failure", () => {
  const fixture = `${components}Fixture.tsx`;
  assertEquals(
    runStatusViolations(
      fixture,
      `
    import { runStatusFeedback as verdict } from "@otk/client";
    const Notice = (props) => <NoticeRow feedback={verdict(props.status)} />;
    const Retry = (props) => props.part.runAttempt && <p>Running session failed</p>;
    const Step = (message) => message.error && <p>Failed: {message.error.message}</p>;
  `,
    ),
    [
      "only ReplyRunStatus renders the run verdict",
      "step and retry evidence do not decide failure in a view",
      "views cannot author a second verdict label",
      "step and retry evidence do not decide failure in a view",
      "views cannot author a second verdict label",
      "step and retry evidence do not decide failure in a view",
    ],
  );
  assertEquals(
    runStatusViolations(
      message,
      `
    import ReplyRunStatus from "./ReplyRunStatus.tsx";
    const Footer = (props) => <ReplyRunStatus status={props.runStatus} />;
  `,
    ),
    [],
  );
});
