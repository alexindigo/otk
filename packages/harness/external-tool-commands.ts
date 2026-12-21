// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type {
  ExternalToolRegistration,
  ToolEvidence,
  ToolProbeResult,
} from "./external-tool-signins.ts";
import {
  recognizeCodePromptSignIn,
  recognizeGoogleOAuthSignIn,
} from "./sign-in-recognizer.ts";
import {
  normalizeProviderAccount,
  type SignInTerminalLaunch,
} from "@otk/protocol";

type Result = { code: number; stdout: string; stderr: string };
type Run = (argv: readonly string[], signal: AbortSignal) => Promise<Result>;
export type CredentialCommand = (
  action: "probe" | "login" | "logout",
  home: string,
) => readonly [string, ...string[]];

function nativeProbeResult(result: Result): ToolProbeResult {
  try {
    const { loggedIn, email, planTier, subscriptionType, orgName } = parseJson<
      Record<string, unknown>
    >(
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

export { nativeProbeResult as claudeProbeResult };

export function claudeEvidence(result: Result): ToolEvidence {
  return nativeProbeResult(result).state;
}

export function agyProbeResult(result: Result): ToolProbeResult {
  if (result.code !== 0) return { state: "unavailable" };
  const state = result.stdout.trim();
  if (state === "signed-in" || state === "signed-out") return { state };
  if (state.startsWith("{")) {
    try {
      const probe = parseJson<Record<string, unknown>>(state);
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
  const executable = "claude";
  const codeName = "Claude Code";
  const tools: ExternalToolRegistration[] = [{
    id: executable,
    name: codeName,
    description: `Uses ${codeName}'s own sign-in ${where}`,
    async probe(signal) {
      return nativeProbeResult(
        await run([executable, "auth", "status"], signal),
      );
    },
    launch: () => launch([executable, "auth", "login", "--claudeai"]),
    recognize: recognizeCodePromptSignIn,
    async signOut(signal) {
      const result = await run([executable, "auth", "logout"], signal);
      if (result.code !== 0) {
        throw new Error(`Could not sign out of ${codeName}.`);
      }
    },
  }];
  if (credentialCommand) {
    const name = "Antigravity";
    tools.push({
      id: "antigravity",
      name: `${name} CLI (agy)`,
      description:
        `Uses ${name}'s private sign-in ${where}. Complete the browser step and paste the code into the terminal.`,
      standalone: true,
      async probe(signal) {
        return agyProbeResult(
          await run(credentialCommand("probe", home), signal),
        );
      },
      launch: () => launch(credentialCommand("login", home)),
      recognize: recognizeGoogleOAuthSignIn,
      async signOut(signal) {
        const result = await run(credentialCommand("logout", home), signal);
        if (result.code !== 0) {
          throw new Error(`Could not sign out of ${name}.`);
        }
      },
    });
  }
  return tools;
}
