// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { CommandHub, type ShellNavigationState } from "@otk/client";
import { bindDestinationRetry } from "../shell/commands/destination-retry.ts";

Deno.test("destination retry preserves the owner's publication even if loading immediately fails again", async () => {
  const failed = { title: "Session", phase: "unavailable" } as const;
  let load: ShellNavigationState["destinationLoad"] = failed;
  const { action } = bindDestinationRetry(new CommandHub(), {
    destinationLoad: () => load,
    retryDestination(published) {
      load = { ...failed, phase: "loading" };
      queueMicrotask(() => load = failed);
      published?.();
    },
  });

  assertEquals(await action.run(), { kind: "shown" });
  assertEquals(load, failed);
});

Deno.test("destination removal without an owner publication is not a retry", async () => {
  let load: ShellNavigationState["destinationLoad"] = {
    title: "Session",
    phase: "unavailable",
  };
  const { action } = bindDestinationRetry(new CommandHub(), {
    destinationLoad: () => load,
    retryDestination() {
      load = undefined;
    },
  });

  const result = await action.run();
  assertEquals(result.kind, "refused");
  if (result.kind === "refused") {
    assertEquals(
      result.feedback.failure?.reason,
      "The destination did not start loading.",
    );
  }
});
