// SPDX-License-Identifier: LGPL-3.0-only
import type { CommandHub, ShellNavigation } from "@otk/client";

export function bindDestinationRetry(
  commands: CommandHub,
  navigation: Pick<ShellNavigation, "destinationLoad" | "retryDestination">,
) {
  const id = "navigation.retry";
  const release = commands.register({
    id,
    title: "Retry loading this destination",
    description: "Try loading this destination again.",
    category: "Navigation",
    scope: "control",
    enabled: () => navigation.destinationLoad()?.phase === "unavailable",
    run({ published }) {
      return navigation.retryDestination(published);
    },
  });
  return {
    release,
    action: commands.control(id, undefined, {
      target: { label: "Selected destination" },
      unshown: "The destination did not start loading.",
      recovery: "Reconnect and try loading this destination again.",
    }),
  };
}
