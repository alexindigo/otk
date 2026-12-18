// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalToolRegistration,
  ToolEvidence,
} from "./external-tool-signins.ts";
import {
  createCodePromptSignInRecognizer,
  recognizeGoogleOAuthSignIn,
} from "./sign-in-recognizer.ts";
import type { SignInTerminalLaunch } from "@otk/protocol";

type Result = { code: number; stdout: string; stderr: string };
type Run = (argv: readonly string[], signal: AbortSignal) => Promise<Result>;
export type CredentialCommand = (
  action: "probe" | "login" | "logout",
  home: string,
) => readonly [string, ...string[]];

export function claudeEvidence(result: Result): ToolEvidence {
  try {
    const { loggedIn } = JSON.parse(result.stdout);
    if (loggedIn === true && result.code === 0) return "signed-in";
    if (loggedIn === false && [0, 1].includes(result.code)) return "signed-out";
  } catch { /* There is no structured auth evidence. */ }
  return "unavailable";
}

export function agyEvidence(result: Result): ToolEvidence {
  const state = result.stdout.trim();
  if (result.code === 0 && (state === "signed-in" || state === "signed-out")) {
    return state;
  }
  return "unavailable";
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
      return claudeEvidence(await run([executable, "auth", "status"], signal));
    },
    launch: () => launch([executable, "auth", "login", "--claudeai"]),
    recognize: createCodePromptSignInRecognizer([
      `${executable}.ai`,
      "console.anthropic.com",
    ]),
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
        return agyEvidence(await run(credentialCommand("probe", home), signal));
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
