// SPDX-License-Identifier: LGPL-3.0-only
import type { V2Event } from "./stream.ts";

/** Only a durable user-shell message owns a shell completion clock. */
export function completedShellTerminal(message: {
  type?: unknown;
  time?: { completed?: unknown };
}): number | undefined {
  const terminal = message.time?.completed;
  return message.type === "shell" && typeof terminal === "number" &&
      Number.isSafeInteger(terminal) && terminal > 0
    ? terminal
    : undefined;
}

/** SQL mirror of completedShellTerminal, scoped to native session_message. */
export function completedShellPredicateSql(alias = "m"): string {
  return `${alias}.type='shell' AND json_valid(${alias}.data) AND json_type(${alias}.data,'$.time.completed')='integer' AND json_extract(${alias}.data,'$.time.completed') BETWEEN 1 AND 9007199254740991`;
}

/** Mirror native message-updater.ts: session.shell.ended updates a type=shell
 * message at event.created. Generic shell lifecycle events never do so. */
export function sessionShellTerminal(event: V2Event): number | undefined {
  if (event.type === "session.shell.ended") {
    const shell = event.data.shell;
    if (
      typeof event.data.sessionID !== "string" ||
      !shell || typeof shell !== "object" ||
      typeof Reflect.get(shell, "id") !== "string"
    ) return;
    return completedShellTerminal({
      type: "shell",
      time: { completed: event.created },
    });
  }
  if (
    event.type !== "session.message.created" &&
    event.type !== "session.message.updated"
  ) return;
  const message = event.data.message;
  if (!message || typeof message !== "object") return;
  return completedShellTerminal(message);
}
