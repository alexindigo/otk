// SPDX-License-Identifier: LGPL-3.0-only
import { setTimeout as delay } from "node:timers/promises";
import type { SessionScale } from "./session-scale.ts";
import { V2SessionScale } from "./v2-session-scale.ts";

async function v2ScaleTools(
  native: V2SessionScale,
  directory: string,
  cancel?: AbortSignal,
): Promise<string[]> {
  const deadline = AbortSignal.timeout(15_000);
  const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
  const input = { location: { directory } };
  const api = native.native.api;
  try {
    signal.throwIfAborted();
    await api.model.list(input, { signal });
    while (true) {
      signal.throwIfAborted();
      const { data } = await api.agent.list(input, { signal });
      if (data.length !== 0) return data.map(({ id }) => id);
      await delay(100, undefined, { signal });
    }
  } finally {
    signal.throwIfAborted();
  }
}

/** HTTP health precedes native project tool initialization, as in Opencode.#ready. */
export async function scaleReadiness(
  native: SessionScale | V2SessionScale,
  signal?: AbortSignal,
) {
  const receipts: { directory: string; tools: string[] }[] = [];
  for (
    const directory of new Set(native.manifest.sessions.map((s) => s.directory))
  ) {
    const tools = native instanceof V2SessionScale
      ? await v2ScaleTools(native, directory, signal)
      : await native.request<unknown>("/experimental/tool/ids", { directory });
    if (
      !Array.isArray(tools) || !tools.length ||
      !tools.every((tool) => typeof tool === "string" && tool.length > 0)
    ) {
      throw new Error(
        "Native scale tool registry returned an invalid readiness snapshot",
      );
    }
    receipts.push({ directory, tools });
  }
  return receipts;
}
