// SPDX-License-Identifier: LGPL-3.0-only
import { nativeModel } from "./selection.ts";
import { HarnessError } from "@otk/harness";
import type { Client, NativeOperation } from "./client.ts";
import type { Directory } from "./directory.ts";
import type { ErrorRequest } from "./errors.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { submissionID } from "./submission-id.ts";
import type { NativeSelection, NativeSubmissionReceipt } from "./submission.ts";
export interface NativeLaunch {
  admitted: Promise<void>;
  settled: Promise<void>;
}
export type Launch = (
  sessionID: string,
  operation: NonNullable<ErrorRequest["operation"]>,
  path: string,
  options: Parameters<Client["request"]>[1] & {
    operation?: import("./client.ts").NativeOperation;
  },
) => NativeLaunch | void;

/** Every successful receipt requires native admission, even without a request owner. */
export async function awaitLaunch(
  launch: NativeLaunch | void,
  scoped: boolean,
) {
  if (!launch) return;
  if (scoped) await Promise.all([launch.admitted, launch.settled]);
  else await launch.admitted;
}
export function shell(
  client: Client,
  directory: Directory,
  launch: Launch,
) {
  return {
    async shell(
      input: Pick<NativeSelection, "agent" | "model"> & {
        sessionID: string;
        messageID?: string;
        command: string;
      },
      operation?: NativeOperation,
    ): Promise<NativeSubmissionReceipt> {
      const messageID = input.messageID ?? submissionID();
      const dir = await directory.resolve(input.sessionID);
      const agent = input.agent ??
        (await client.json<{ name: string; hidden?: boolean; mode: string }[]>(
          "/agent",
          { lane: "interactive", query: { directory: dir } },
        )).find((agent) => !agent.hidden && agent.mode !== "subagent")?.name;
      if (!agent) {
        throw new HarnessError(
          "agent",
          "No visible primary agent available",
        );
      }
      const launched = launch(
        input.sessionID,
        "shell",
        `/session/${encodeURIComponent(ids.decode(input.sessionID))}/shell`,
        {
          lane: "interactive",
          method: "POST",
          query: { directory: dir },
          classification: "effect",
          ...(operation ? { operation } : {}),
          body: {
            messageID,
            command: input.command,
            agent,
            ...(input.model ? { model: nativeModel(input.model) } : {}),
          },
        },
      );
      await awaitLaunch(launched, !!operation);
      return { messageID, state: "started" };
    },
  };
}
