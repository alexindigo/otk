// SPDX-License-Identifier: LGPL-3.0-only
import { QuestionIcon } from "../ChromeIcons.tsx";
import "./QuestionTool.css" with { type: "text" };
import { QuestionCallRecord } from "../QuestionAnswers.tsx";
import type { QuestionCall } from "@otk/protocol";
import type { ToolRegistry } from "../../registries/renderers.ts";
import { countLabel } from "./count.ts";
export function registerQuestionTool(tools: ToolRegistry): void {
  tools.registerTyped(
    "question",
    (props) => <QuestionTool call={props.call} />,
    (call) => ({
      icon: QuestionIcon,
      verb: "Ask",
      summary: countLabel(call.questions.length, "question"),
    }),
  );
}
export default function QuestionTool(props: { call: QuestionCall }) {
  return (
    <div class="otk-questions">
      <QuestionCallRecord call={props.call} />
    </div>
  );
}
