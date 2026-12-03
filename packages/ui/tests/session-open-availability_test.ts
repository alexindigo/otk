// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { type CommandContext, CommandHub } from "@otk/client";
import { sessionOpenControl } from "../components/session-open.ts";
import {
  registerSessionCommands,
  registerSessionTargetCommands,
} from "../shell/commands/sessions.ts";

const commands = (
  context: () => CommandContext = () => ({
    sidecar: "one",
    session: "current",
  }),
) => {
  const hub = new CommandHub(context);
  registerSessionCommands(hub, {
    available: () => true,
    create: () => Promise.resolve(),
    open() {},
    child: () => true,
    older: () => Promise.resolve(),
    retry: () => Promise.resolve(),
  });
  return hub;
};

Deno.test("an Open offer for the session on screen is not offered", () => {
  const hub = commands();
  assertEquals(hub.availability("session.child", undefined, "current"), {
    available: false,
    reason: "Already open",
    hidden: true,
  });
  assertEquals(hub.availability("session.child", undefined, "other"), {
    available: true,
  });
});

Deno.test("a selected session behind another view is not an already-open offer", () => {
  let viewing = false;
  const hub = commands(() => ({ sidecar: "one", session: "current", viewing }));
  assertEquals(hub.availability("session.child", undefined, "current"), {
    available: true,
  });
  viewing = true;
  assertEquals(hub.availability("session.child", undefined, "current"), {
    available: false,
    reason: "Already open",
    hidden: true,
  });
});

Deno.test("Open requires the navigation owner's publication, not only retained selection", async () => {
  let session = "current", viewing = false, reveal = false;
  const hub = new CommandHub(() => ({ sidecar: "one", session, viewing }));
  registerSessionCommands(hub, {
    available: () => true,
    create: () => Promise.resolve(),
    open() {},
    child: (id, published) => {
      session = id;
      if (reveal) {
        viewing = true;
        published?.();
      }
      return true;
    },
    older: () => Promise.resolve(),
    retry: () => Promise.resolve(),
  });
  const action = sessionOpenControl(hub, "other", "Other session");
  assertEquals((await action.run()).kind, "refused");
  reveal = true;
  assertEquals((await action.run()).kind, "shown");
});

for (
  const command of ["session.open", "session.open-target", "session.child"]
) {
  Deno.test(`${command} forwards the invocation publication to the navigation owner`, async () => {
    const target = { sidecarId: "one", sessionID: "other" };
    const hub = new CommandHub(() => ({ sidecar: "one", session: "current" }));
    const completion = Promise.withResolvers<boolean>();
    const invoked = Promise.withResolvers<void>();
    function open(input: typeof target, published?: () => void) {
      assertEquals(input, target);
      published?.();
      invoked.resolve();
      return completion.promise;
    }
    registerSessionCommands(hub, {
      available: () => true,
      create: () => Promise.resolve(),
      open,
      child: (sessionID, published) =>
        open({ sidecarId: "one", sessionID }, published),
      older: () => Promise.resolve(),
      retry: () => Promise.resolve(),
    });
    registerSessionTargetCommands(hub, {
      current: () => ({ sidecarId: "one", sessionID: "current" }),
      exists: () => true,
      connected: () => true,
      open,
      close: () => Promise.resolve(false),
      closeNested: () => Promise.resolve(false),
      hasNested: () => false,
    });
    const result = hub.control(
      command,
      command === "session.child" ? target.sessionID : target,
      { target, unshown: "No session opened", recovery: "Try again" },
    ).run();
    const observed = await Promise.race([
      result,
      invoked.promise.then(() => ({ kind: "pending" } as const)),
    ]);
    completion.resolve(false);
    assertEquals(observed, { kind: "shown" });
    assertEquals(await result, { kind: "shown" });
  });
}

Deno.test("routing to the current session stays an ordinary re-selection", () => {
  // Notification defaults, the project picker and rows route without offering.
  assertEquals(
    commands().availability("session.open", undefined, {
      sidecarId: "one",
      sessionID: "current",
    }),
    { available: true },
  );
});

Deno.test("session preview offers share self-target availability with entity cards", () => {
  let viewing = true;
  const hub = commands(() => ({ sidecar: "one", session: "current", viewing }));
  registerSessionTargetCommands(hub, {
    hasNested: () => false,
    closeNested: () => Promise.resolve(false),
    current: () => ({ sidecarId: "one", sessionID: "current" }),
    exists: () => true,
    connected: () => true,
    open: () => true,
    close: () => Promise.resolve(true),
  });
  const current = {
    sidecarId: "one",
    sessionID: "current",
  };
  assertEquals(hub.availability("session.open-target", undefined, current), {
    available: true,
  });
  assertEquals(
    hub.control("session.open-target", current, {
      target: current,
      shown: () => true,
      unshown: "No view opened",
      recovery: "Choose another session",
    }).availability(),
    {
      available: false,
      reason: "Already open",
      hidden: true,
    },
  );
  assertEquals(
    hub.availability("session.open-target", undefined, {
      sidecarId: "two",
      sessionID: "current",
    }),
    { available: true },
  );
  viewing = false;
  assertEquals(
    hub.control("session.open-target", current, {
      target: current,
      shown: () => true,
      unshown: "No view opened",
      recovery: "Choose another session",
    }).availability(),
    { available: true },
  );
  assertEquals(
    hub.contextActions({ kind: "session", data: current }).some((action) =>
      action.title === "Open"
    ),
    true,
  );
});
