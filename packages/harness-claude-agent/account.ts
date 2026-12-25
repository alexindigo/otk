// SPDX-License-Identifier: LGPL-3.0-only
import { tryParseJson } from "@otk/json";
import type { ContractFailure, Process } from "@otk/contract";
import { claudeFolder } from "./environment.ts";
import { object, type ObjectValue } from "./failure.ts";

export const signInText = "Run claude auth login in this container.";

export const signedOutProblem: ContractFailure = {
  outcome: "unavailable",
  code: "provider-auth",
  text: signInText,
};

/** Whether a reply says that Claude Code has no valid sign-in. A reply from the
 * model proves one; anything else tells nothing. */
export function signInState(frame: ObjectValue): boolean | undefined {
  if (frame.type !== "assistant") return;
  if (frame.error === "authentication_failed") return false;
  const message = object(frame.message);
  return !frame.error && message?.model !== "<synthetic>" ? true : undefined;
}

/** Ask Claude Code itself; it answers without showing any credential. */
export async function readSignIn(
  process: Pick<Process, "run" | "output">,
  executable: string,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  const { handle } = await process.run({
    argv: [executable, "auth", "status", "--json"],
    ...claudeFolder(),
  }, { signal });
  const { stdout, stderr } = await process.output({ handle }, { signal });
  void stderr.pipeTo(new WritableStream()).catch(() => {});
  const answer = object(
    tryParseJson(await new Response(stdout as BodyInit).text()),
  );
  return typeof answer?.loggedIn === "boolean" ? answer.loggedIn : undefined;
}
