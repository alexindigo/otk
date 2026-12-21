// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";
import { property } from "./syntax.ts";
import { rules, selectorAlternatives } from "./styles.ts";
import { textLayoutErrors } from "./text-layout.ts";

const shell = "packages/ui/state/shell.ts";
const model = "packages/ui/components/work-log.ts";
const footer = "packages/client/message-presentation.ts";
const actions = "packages/ui/features/work.tsx";
const view = /\/Work(?:Strip|PanelView|RunList)\.tsx$/;
const turnView = /\/(?:Message|TurnUsage|WorkPanelView|message-layout)\.tsx?$/;
const workStyle = /\/(?:WorkStrip|WorkPanelView)\.css$/;
const retired = /^(?:WorkLog|workDisclosure|revealWork|openWorkLogs)$/;

export function workLogErrors(files: ReadonlyMap<string, string>): string[] {
  const errors: string[] = [];
  const constructors = new Set<string>();
  for (const [path, text] of files) {
    if (!/^packages\/(?:ui|client)\//.test(path)) continue;
    const report = (rule: string, detail: string) =>
      errors.push(`${rule} ${path}: ${detail}`);
    if (path.endsWith(".css")) {
      if (!workStyle.test(path) && !text.includes("otk-work-")) continue;
      for (const { selector, declarations } of rules(text)) {
        for (const branch of selectorAlternatives(selector)) {
          if (/\.otk-work-log(?:$|[\s.#:>+~\[]|-)/.test(branch)) {
            report("W3", `retired selector ${branch}`);
          }
        }
        if (!workStyle.test(path)) continue;
        for (const [key, value] of declarations) {
          if (
            /^(?:--work-|(?:min-|max-)?(?:inline-size|block-size|width|height)|grid-template)/
              .test(key) &&
            /\b[1-9]\d*(?:\.\d+)?(?:px|ch|rem|em)\b/i.test(value)
          ) {
            report("W4", `${selector} ${key} must use a sizing token`);
          }
        }
      }
      continue;
    }
    if (!/\.tsx?$/.test(path)) continue;
    if (
      !view.test(path) && !turnView.test(path) &&
      !path.endsWith("/ToolFrame.tsx") &&
      !/WorkPanel|WorkModel|Disclosures|workRuns|WorkLog|workDisclosure|revealWork|openWorkLogs|tool\.toggle|rightCollapsed/
        .test(text)
    ) continue;
    const source = new Source(text, path);
    for (const node of source.all) {
      if (
        (node.type === "Identifier" || node.type === "JSXIdentifier") &&
        retired.test(node.name)
      ) {
        report("W3", `retired ${node.name}`);
      }
      if (
        node.type === "AssignmentExpression" && view.test(path) &&
        /\.(?:rightView|rightCollapsed)$/.test(source.name(node.left) ?? "")
      ) {
        report("W3", "views must not write Work layout");
      }
      if (
        node.type !== "CallExpression" &&
        node.type !== "OptionalCallExpression" && node.type !== "NewExpression"
      ) continue;
      const name = source.name(node.callee) ?? "";
      const leaf = name.split(".").at(-1)!;
      if (
        leaf === "WorkPanel" && node.type === "NewExpression" ||
        leaf === "createWorkModel"
      ) {
        if (path !== shell || constructors.has(leaf)) {
          report("W1", `one shell ${leaf} owner`);
        }
        constructors.add(leaf);
      }
      if (
        view.test(path) &&
        /^(?:createSignal|createStore|setTimeout|setInterval|requestAnimationFrame|Date\.now)$/
          .test(name)
      ) {
        report("W1", `${name} does not own Work selection or time in a view`);
      }
      if (
        leaf === "workRuns" && path !== model ||
        view.test(path) &&
          /^(?:workLogBookkeeping|passiveRecord|foldRecords|permissionTool|toolWaitingForPermission|agentSwatch|elapsed|workDuration|workTiming)$/
            .test(leaf) ||
        turnView.test(path) && path !== footer &&
          /^(?:derivedValue|reportedTokens|usageCost|usageTokens)$/.test(leaf)
      ) {
        report("W2", `read the prepared projection instead of ${leaf}`);
      }
      if (
        leaf === "createDisclosures" && path !== shell &&
          path !== "packages/client/transcript-interaction.ts" ||
        leaf === "Disclosures" && node.type === "NewExpression"
      ) report("W3", "reuse the transcript disclosure owner");
      if (
        view.test(path) && path !== actions &&
        /\.(?:shown|show|step)$/.test(name) && /panel/i.test(name)
      ) {
        report("W3", "route Work selection through its shell port");
      }
      if (leaf === "contextTarget" && path.endsWith("/ToolFrame.tsx")) {
        const fn = source.value(node.arguments[0]);
        if (
          fn?.type !== "ArrowFunctionExpression" ||
          fn.body.type !== "ObjectExpression"
        ) continue;
        const data = fn.body.properties.find((p) =>
          p.type === "ObjectProperty" && property(p.key) === "data"
        );
        if (
          data?.type !== "ObjectProperty" ||
          data.value.type !== "ObjectExpression" ||
          !data.value.properties.some((p) =>
            p.type === "ObjectProperty" && property(p.key) === "placement" &&
            source.name(p.value)?.split(".").at(-1) === "useRecordPlacement"
          )
        ) {
          report("W3", "the tool menu must capture resolved record placement");
        }
      }
    }
  }
  const workSurfaces = new Map(
    [...files].filter(([path]) => view.test(path) || workStyle.test(path)),
  );
  return [
    ...errors,
    ...textLayoutErrors(workSurfaces).map((error) => `W4 ${error}`),
  ];
}
