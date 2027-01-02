// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import {
  isToolCallLive,
  permissionTool,
  toolFailure,
  toolFailureEvidence,
  toolWaitingForPermission,
} from "@otk/client";
import type {
  PartPresentation,
  PartRegistry,
  ToolRegistry,
} from "../../registries/renderers.ts";
import ToolLine from "../ToolLine.tsx";
import type { ToolCall } from "@otk/protocol";

const admitsTool = (details: boolean, call: ToolCall, failed: boolean) =>
  details || call.status !== "completed" || failed;
export function registerToolPart(
  parts: PartRegistry,
  tools: ToolRegistry,
): void {
  parts.registerTyped(
    "tool",
    (props) => {
      const call = () =>
        props.preparedTool?.call ??
          permissionTool(props.part.call, props.permissions);
      return (
        <Show
          when={admitsTool(
            props.prefs.toolDetails,
            call(),
            !!toolFailure(call()),
          )}
        >
          <ToolLine
            call={call()}
            turnLive={props.turnLive}
            row={props.row}
            prefs={props.prefs}
            onOpenChild={props.onOpenChild}
            genericOutput={props.prefs.genericToolOutput}
            directory={props.directory}
            waiting={props.preparedTool?.waiting ??
              toolWaitingForPermission(call(), props.permissions)}
          />
        </Show>
      );
    },
    ({ call }, prefs, context) => {
      const evidence = toolFailureEvidence(call);
      const failureReason = evidence?.message;
      const required = !!failureReason;
      const work = admitsTool(prefs.toolDetails, call, required)
        ? { ...call.time, liveEligible: isToolCallLive(true, call) }
        : undefined;
      return {
        required,
        work,
        // Work grouping does not need to prepare tool headers until it reads run facts.
        get run(): PartPresentation["run"] {
          const p = tools.presentation(call, context);
          const description = "description" in call
            ? call.description
            : undefined;
          const toolName = call.tool === "external" ? call.name : call.tool;
          return {
            lane: p.category === "delegation" ? "delegation" : undefined,
            agent: p.entity?.label,
            failureReason,
            toolError: evidence &&
              { ...evidence, tool: call.sourceName ?? toolName },
            label: description || [p.verb, p.target].filter(Boolean).join(" "),
            merge: p.runs
              ? { key: `tool:${toolName}`, verb: p.verb, ...p.runs }
              : undefined,
            child: call.childSessionID,
          };
        },
      };
    },
  );
}
