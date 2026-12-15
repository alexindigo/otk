// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import type { MessageFact } from "@otk/contract";
import {
  CommandHub,
  createHarnessCommands,
  registerPreferenceCommands,
} from "@otk/client";
import {
  type CommandOption,
  DEFAULT_PREFS,
  type HistoryEntry,
  mergeHistory,
  storedHandoffDeferral,
  usageHeader,
  UsageLedger,
} from "@otk/protocol";
import {
  type HostedHarness,
  hostedMessage,
  requireHostedCapability,
} from "./hosted-registration.ts";

declare module "@otk/protocol" {
  interface CapabilityContracts {
    "b5.uninstalled": { inspect(): string };
  }
}

/** Compile-only: an open contract contribution is not a stock implementation. */
function absentPort(adapter: HostedHarness) {
  const port = adapter.capabilities["b5.uninstalled"];
  // @ts-expect-error An uninstalled contributed port cannot be used unconditionally.
  return port.inspect();
}

export function inspectHostedCapabilities(adapter: HostedHarness): void {
  assertEquals(typeof absentPort, "function");
  assertEquals(adapter.capabilities["b5.uninstalled"], undefined);
  assertThrows(
    () => requireHostedCapability(adapter.capabilities, "b5.uninstalled"),
    Error,
    "unavailable",
  );
  assertEquals(
    typeof requireHostedCapability(adapter.capabilities, "prompt").prompt,
    "function",
  );
}

export function composeHistory(...entries: HistoryEntry[][]) {
  return mergeHistory(entries);
}

export function storedHostedDeferral(
  message: MessageFact & { sessionID: string },
) {
  return storedHandoffDeferral(hostedMessage(message));
}

export function hostedUsageLedger(sessionID: string) {
  const ledger = new UsageLedger(sessionID);
  return {
    upsert(fact: MessageFact & { sessionID: string }) {
      const message = hostedMessage(fact);
      if (message.role !== "assistant") {
        throw new Error("Expected an assistant call");
      }
      return ledger.upsert(usageHeader(message));
    },
    summary(turn: string) {
      return ledger.summary(turn);
    },
  };
}

export async function checkReasoningCommands(
  commands: CommandOption[],
): Promise<void> {
  const hub = new CommandHub();
  let prefs = { ...DEFAULT_PREFS };
  const release = registerPreferenceCommands(hub, {
    ready: () => true,
    prefs: () => prefs,
    set: (key, value) => {
      prefs = { ...prefs, [key]: value };
      return Promise.resolve();
    },
  });
  const owner = createHarnessCommands(hub, {
    available: () => true,
    execute: () => {
      throw new Error("not a native submission");
    },
  });
  try {
    owner.update(commands);
    await hub.run(hub.resolveSlash("thinking")!);
    assertEquals(prefs.thinking, "show");
    await hub.run(hub.resolveSlash("toggle-thinking")!);
    assertEquals(prefs.thinking, "hide");
  } finally {
    owner.dispose();
    release();
  }
}
