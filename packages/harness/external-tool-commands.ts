// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalToolRegistration,
  ToolEvidence,
  ToolProbeResult,
} from "./external-tool-signins.ts";
import {
  normalizeProviderAccount,
  type SignInTerminalLaunch,
} from "@otk/protocol";

type Result = { code: number; stdout: string; stderr: string };
type Run = (argv: readonly string[], signal: AbortSignal) => Promise<Result>;
export type CredentialCommand = (
  action: "probe" | "login",
  home: string,
) => readonly [string, ...string[]];

function nativeProbeResult(result: Result): ToolProbeResult {
  try {
    const { loggedIn, email, planTier, subscriptionType, orgName } = JSON.parse(
      result.stdout,
    );
    if (loggedIn === true && result.code === 0) {
      const account = normalizeProviderAccount({
        email,
        plan: planTier ?? subscriptionType,
        org: orgName,
      });
      return account ? { state: "signed-in", account } : { state: "signed-in" };
    }
    if (loggedIn === false && [0, 1].includes(result.code)) {
      return { state: "signed-out" };
    }
  } catch { /* There is no structured auth evidence. */ }
  return { state: "unavailable" };
}

export function claudeEvidence(result: Result): ToolEvidence {
  return nativeProbeResult(result).state;
}

function agyProbeResult(result: Result): ToolProbeResult {
  if (result.code !== 0) return { state: "unavailable" };
  const state = result.stdout.trim();
  if (state === "signed-in" || state === "signed-out") return { state };
  if (state.startsWith("{")) {
    try {
      const probe = JSON.parse(state);
      if (probe.state === "signed-in") {
        const account = normalizeProviderAccount({ email: probe.email });
        return account
          ? { state: "signed-in", account }
          : { state: "signed-in" };
      }
    } catch { /* There is no structured auth evidence. */ }
  }
  return { state: "unavailable" };
}

export function agyEvidence(result: Result): ToolEvidence {
  return agyProbeResult(result).state;
}

export function externalToolCommands(
  home: string,
  scope: "host" | "container",
  run: Run,
  launch: (
    argv: readonly [string, ...string[]],
  ) => SignInTerminalLaunch | undefined,
  credentialCommand?: CredentialCommand,
): ExternalToolRegistration[] {
  const where = scope === "container" ? "in this container" : "on this machine";
  const tools: ExternalToolRegistration[] = [{
    id: "claude",
    name: "Claude Code",
    description: `Uses Claude Code's own sign-in ${where}`,
    async probe(signal) {
      return nativeProbeResult(
        await run(["claude", "auth", "status"], signal),
      );
    },
    launch: () => launch(["claude", "auth", "login", "--claudeai"]),
  }];
  if (credentialCommand) {
    tools.push({
      id: "antigravity",
      name: "Antigravity CLI (agy)",
      description:
        `Uses Antigravity's private sign-in ${where}. Complete the browser step and paste the code into the terminal.`,
      standalone: true,
      async probe(signal) {
        return agyProbeResult(
          await run(credentialCommand("probe", home), signal),
        );
      },
      launch: () => launch(credentialCommand("login", home)),
    });
  }
  return tools;
}
