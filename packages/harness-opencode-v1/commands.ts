// SPDX-License-Identifier: LGPL-3.0-only
import { nativeCommandModel, nativeVariant } from "./selection.ts";
import { HarnessError } from "@otk/harness";
import type { CommandsRunInput } from "@otk/contract";
import type { AttachmentPolicy } from "./native-policies.ts";
import type { Client, NativeOperation } from "./client.ts";
import type { HistoryPart } from "./history-types.ts";
import type { Directory } from "./directory.ts";
import { awaitLaunch, type Launch } from "./shell.ts";
import { mapPromptParts } from "./prompt.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { DirectoryCatalogs } from "./catalogs.ts";
import { type NativeCommand, nativeCommands } from "./command-vocabulary.ts";
import { submissionID } from "./submission-id.ts";
import type { NativeSelection, NativeSubmissionReceipt } from "./submission.ts";

interface NativeCommandInput
  extends
    Pick<CommandsRunInput, "arguments" | "command" | "skill">,
    NativeSelection {
  sessionID: string;
  messageID?: string;
  parts?: Extract<HistoryPart, { kind: "file" }>[];
}

export function commands(
  client: Client,
  directory: Directory,
  launch: Launch,
  catalogs?: DirectoryCatalogs,
  policy?: AttachmentPolicy,
) {
  return {
    async listCommands(sessionID: string, signal?: AbortSignal) {
      const dir = await directory.resolve(sessionID, signal);
      if (catalogs) {
        const [commands, skills] = await Promise.all([
          catalogs.get(dir, "commands", signal),
          catalogs.get(dir, "skills", signal),
        ]);
        return mergeCommands(commands, skills);
      }
      const [commands, skills] = await Promise.all([
        client.json<{ name: string; description?: string; source?: string }[]>(
          "/command",
          { lane: "interactive", query: { directory: dir }, signal },
        ),
        client.json<{ name: string; description?: string }[]>("/skill", {
          lane: "interactive",
          query: { directory: dir },
          signal,
        }),
      ]);
      return mergeCommands(mapCommands(commands), skills);
    },
    async command(
      input: NativeCommandInput,
      operation?: NativeOperation,
    ): Promise<NativeSubmissionReceipt> {
      const messageID = input.messageID ?? submissionID();
      const dir = await directory.resolve(input.sessionID);
      if (input.skill) {
        const native = await client.json<{ name: string; source?: string }[]>(
          "/command",
          {
            lane: "interactive",
            query: { directory: dir },
            signal: operation?.signal,
          },
        );
        const command = native.find((command) =>
          command.name === input.skill!.name
        );
        if (command?.source !== "skill") {
          throw new HarnessError(
            "command",
            command
              ? skillConflict(input.skill.name)
              : "That skill is no longer available",
          );
        }
      }
      const launched = launch(
        input.sessionID,
        "command",
        `/session/${encodeURIComponent(ids.decode(input.sessionID))}/command`,
        {
          lane: "interactive",
          method: "POST",
          query: { directory: dir },
          classification: "effect",
          ...(operation ? { operation } : {}),
          body: {
            messageID,
            command: input.skill?.name ?? input.command,
            arguments: input.arguments,
            agent: input.agent,
            variant: nativeVariant(input.variant),
            model: input.model ? nativeCommandModel(input.model) : undefined,
            parts: await mapPromptParts(
              input.parts || [],
              dir,
              operation,
              policy,
            ),
          },
        },
      );
      await awaitLaunch(launched, !!operation);
      return { messageID, state: "accepted" };
    },
  };
}
export function mapCommands(
  commands: { name: string; description?: string; source?: string }[],
): NativeCommand[] {
  return [
    ...commands.filter((command) => command.source !== "skill").map((
      command,
    ): NativeCommand => ({
      name: command.name,
      description: command.description,
      aliases: [],
      source: command.source === "mcp" ? "mcp" : "server",
      priority: 10,
      skillConflict: skillConflict(command.name),
    })),
    ...nativeCommands(),
  ];
}
function skillConflict(name: string): string {
  return `Shadowed by the server command /${name} in opencode 1.x`;
}
export function mergeCommands(
  commands: NativeCommand[],
  skills: { name: string; description?: string }[],
): NativeCommand[] {
  return [
    ...commands,
    ...skills.map((skill): NativeCommand => ({
      name: skill.name,
      description: skill.description,
      aliases: [],
      source: "skill",
    })),
  ];
}
