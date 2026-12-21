// SPDX-License-Identifier: LGPL-3.0-only
import type { Command } from "@otk/client";

/** Plain callbacks get only the action input. Command context is opt-in. */
export type ActionHandler<A, R> =
  | ((args: A) => R | Promise<R>)
  | Pick<Command<A, R>, "run">;

export function actionHandler<A, R>(
  handler: ActionHandler<A, R>,
): Command<A, R>["run"] {
  return typeof handler === "function" ? (_, args) => handler(args) : (
    context,
    args,
  ) => handler.run(context, args);
}
