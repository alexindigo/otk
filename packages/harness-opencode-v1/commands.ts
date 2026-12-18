// SPDX-License-Identifier: LGPL-3.0-only
import { nativeCommandModel, nativeVariant } from "./selection.ts";
import { type CommandsCapability, HarnessError } from "@otk/harness";
import type {
  AttachmentPolicy,
  CommandOption,
  OperationContext,
} from "@otk/protocol";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import { awaitLaunch, type Launch } from "./shell.ts";
import { mapPromptParts } from "./prompt.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { DirectoryCatalogs } from "./catalogs.ts";
import { nativeCommands } from "./command-vocabulary.ts";
import { submissionID } from "./submission-id.ts";
export function commands(
  client: Client,
  directory: Directory,
  launch: Launch,
  catalogs?: DirectoryCatalogs,
  policy?: AttachmentPolicy,
  preparationFailed?: (
    sessionID: string,
    error: unknown,
    operation?: OperationContext,
  ) => void | Promise<void>,
): CommandsCapability {
  async function prepareCommand(
    input: Parameters<CommandsCapability["command"]>[0],
    operation?: OperationContext,
  ) {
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
    const session = ids.decode(input.sessionID);
    const body = {
      messageID,
      command: input.skill?.name ?? input.command,
      arguments: input.arguments,
      agent: input.agent,
      variant: nativeVariant(input.variant),
      model: input.model ? nativeCommandModel(input.model) : undefined,
      parts: await mapPromptParts(input.parts || [], dir, operation, policy),
    };
    return { session, dir, body };
  }
  return {
    async listCommands(sessionID, signal) {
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
    async command(input, operation) {
      // Preparation owns only failures before handoff. A launched HTTP
      // rejection is recorded by the launch lifetime, never here.
      const prepared = await prepareCommand(input, operation).catch(
        async function recordPreparationFailure(error) {
          if (!operation?.signal.aborted) {
            await preparationFailed?.(input.sessionID, error, operation);
          }
          throw error;
        },
      );
      const launched = launch(
        input.sessionID,
        "command",
        `/session/${encodeURIComponent(prepared.session)}/command`,
        {
          lane: "interactive",
          method: "POST",
          query: { directory: prepared.dir },
          classification: "effect",
          ...(operation ? { operation } : {}),
          body: prepared.body,
        },
      );
      await awaitLaunch(launched, !!operation);
      return { messageID: prepared.body.messageID, state: "accepted" };
    },
  };
}
export function mapCommands(
  commands: { name: string; description?: string; source?: string }[],
): CommandOption[] {
  return [
    ...commands.filter((command) => command.source !== "skill").map((
      command,
    ): CommandOption => ({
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
  commands: CommandOption[],
  skills: { name: string; description?: string }[],
): CommandOption[] {
  return [
    ...commands,
    ...skills.map((skill): CommandOption => ({
      name: skill.name,
      description: skill.description,
      aliases: [],
      source: "skill",
    })),
  ];
}
