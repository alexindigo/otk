// SPDX-License-Identifier: LGPL-3.0-only
import type { ToolCall } from "@otk/protocol";
import {
  errorFeedback,
  feedbackError,
  type ToolDetailOwner,
  type ToolDetailState,
} from "@otk/client";
import { formatToolPaths } from "./paths.ts";

/** Copy the same authoritative result the tool body displays, not its preview. */
export function toolOutputCopyText(call: ToolCall): string | undefined {
  const result = call.outputContent;
  switch (result?.kind) {
    case "text":
    case "file":
    case "skill":
      return result.text || undefined;
    case "paths":
      return formatToolPaths(result.paths) || undefined;
    default:
      return call.output || undefined;
  }
}

/** Borrow the shared detail cache for this invocation only. Retaining coalesces
 * with expansion and other copy requests; every terminal path releases it. */
export async function loadToolOutput(
  owner: ToolDetailOwner,
): Promise<string | undefined> {
  const release = owner.retain();
  let off = () => {};
  try {
    if (owner.state.state === "failed") owner.retry();
    const detail = await new Promise<ToolDetailState>((resolve) => {
      const settle = (state: ToolDetailState) => {
        if (state.state !== "loading") resolve(state);
      };
      off = owner.subscribe(settle);
      settle(owner.state);
    });
    if (detail.state === "ready") return toolOutputCopyText(detail.call);
    if (detail.state === "failed") {
      throw feedbackError(
        detail.failure || errorFeedback("Tool details unavailable")!,
      );
    }
    return undefined;
  } finally {
    off();
    release();
  }
}

/** Missing output is a refused copy, never a successful clipboard clear. */
export async function copyToolOutput(
  target: { output?: string; loadOutput?(): Promise<string | undefined> },
  copy: (text: string) => Promise<void>,
): Promise<void> {
  const text = target.output ?? await target.loadOutput?.();
  if (!text) throw feedbackError(errorFeedback("No output to copy")!);
  await copy(text);
}
