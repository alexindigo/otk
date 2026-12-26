// SPDX-License-Identifier: LGPL-3.0-only
import type { Options, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { claudeFolder } from "./environment.ts";
import { type ClaudeProcess, PlaceChild } from "./spawn.ts";
import type { SessionFunctions } from "./store.ts";

export type Sdk = typeof import("@anthropic-ai/claude-agent-sdk");
/** What the adapter uses of the SDK. */
export type SdkFunctions = SessionFunctions & Pick<Sdk, "query">;
let loading: Promise<Sdk> | undefined;

/** Load the SDK on first use, so a start without Claude never pays for it. */
export function loadSdk(): Promise<Sdk> {
  return loading ??= import("@anthropic-ai/claude-agent-sdk");
}

export interface LaunchInput {
  process: ClaudeProcess;
  /** The `claude` installed in the place, as a path in the place. */
  executable: string;
  /** Owned by the adapter, never by one call. */
  lifetime: AbortSignal;
  spawned?(child: PlaceChild): void;
}

export type LaunchOptions = Required<
  Pick<
    Options,
    "pathToClaudeCodeExecutable" | "env" | "spawnClaudeCodeProcess"
  >
>;

/** The query options that run Claude Code in the place instead of beside OTK.
 * `env` is explicit: without it the SDK would pass on OTK's own environment. */
export function launchOptions(
  { process, executable, lifetime, spawned }: LaunchInput,
): LaunchOptions {
  return {
    pathToClaudeCodeExecutable: executable,
    ...claudeFolder(),
    spawnClaudeCodeProcess(options: SpawnOptions) {
      const child = new PlaceChild(process, options, lifetime);
      spawned?.(child);
      return child;
    },
  };
}

/** Behave like the `claude` command: its own system prompt and the user's
 * settings. The permission mode comes from those settings, never from here. */
export const cliBehavior = {
  systemPrompt: { type: "preset", preset: "claude_code" },
  settingSources: ["user", "project", "local"],
} satisfies Options;
