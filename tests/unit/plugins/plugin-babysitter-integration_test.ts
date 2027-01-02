// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import { join } from "@std/path";
import { bounded, tempDir, test } from "../../support/resources.ts";
import {
  babysitterFixture,
  childID,
  metadata,
  parentID,
  until,
} from "./babysitter-fixture.ts";
import manifest from "../../../plugins/session-babysitter/manifest.json" with {
  type: "json",
};
import {
  COOLDOWN_MS,
  PING_TEXT,
} from "../../../plugins/session-babysitter/logic.js";

test("built-in Worker: On while idle is quiet, live stop delivers attributed ping, next dot quiet then following dot pings", async () => {
  await using f = await babysitterFixture();
  assertEquals(
    f.feature.snapshotCatalog().plugins.find((plugin) =>
      plugin.pluginId === "session-babysitter"
    )?.name,
    "Session Babysitter",
  );
  await f.toggle(true);
  assertEquals(f.posted, []);
  assertEquals(f.record()?.value, {
    schemaVersion: 1,
    controlRevision: 1,
    enabledAt: 10,
    handledTerminal: 10,
  });
  await f.stop(11);
  const effect = await f.delivered(11);
  const row = f.store.get(parentID, effect.messageID)!;
  assertEquals(row.origin, {
    kind: "plugin",
    source: "builtin",
    pluginId: "session-babysitter",
    label: "Session Babysitter",
  });
  assertMatch(effect.messageID, /^msg_[a-zA-Z0-9]{20,40}$/);
  assertEquals(f.posted[0].parts, [{ kind: "text", text: PING_TEXT }]);
  assertEquals(f.posted[0].selectionEdits, []);
  assertEquals(f.posted[0].agent, "plan");
  assertEquals(f.posted[0].variant, "high");
  assertEquals(
    f.feature.controls(parentID).controls[0].lastPingAt,
    f.record()?.value.ping?.at,
  );
  await f.runPrompt();
  await f.stop(12);
  assertEquals(f.posted.length, 1);
  assertEquals(f.record()?.value.quietTerminal, 12);
  assertEquals(f.record()?.value.handledTerminal, 12);
  await f.stop(13);
  await f.delivered(13);
  assertEquals(f.posted.length, 2);
  assertEquals(f.record()?.value.quietTerminal, undefined);
  assertEquals(f.errors, []);
  assertEquals(f.feature.host.diagnostics, []);
});

test("built-in Worker: child active at Stop #2 consumes quiet slot, then return and Stop #3 pings below 30m", async () => {
  await using f = await babysitterFixture();
  await f.toggle(true);
  await f.stop(11);
  await f.delivered(11);
  const firstPingAt = f.record()!.value.ping!.at;
  f.clock(firstPingAt + 100);
  await f.runPrompt();
  await f.put(metadata({
    id: childID,
    parentID,
    activity: { work: { keys: ["child-run"], fresh: true } },
  }));
  await f.stop(12);
  assertEquals(f.posted.length, 1);
  assertEquals(f.record()?.value.quietTerminal, 12);
  assertEquals(f.record()?.value.handledTerminal, 11); // disqualified, not settled
  await f.put(metadata({ id: childID, parentID }));
  assertEquals(f.posted.length, 1); // same terminal stays retired
  await f.stop(13);
  await f.delivered(13);
  assertEquals(f.posted.length, 2);
  assert(
    f.feature.bridge.recentOccurrences(parentID).at(-1)!.at - firstPingAt <
      COOLDOWN_MS,
  );
  assertEquals(f.errors, []);
});

for (
  const blocker of [
    "child-work",
    "child-question",
    "child-permission",
    "question",
    "permission",
  ] as const
) {
  test(`built-in Worker: first stop disqualified by ${blocker} never revives on the same terminal`, async () => {
    await using f = await babysitterFixture();
    await f.toggle(true);
    if (blocker.startsWith("child-")) {
      const activity = blocker === "child-work"
        ? { work: { keys: ["run"], fresh: true } }
        : blocker === "child-question"
        ? { inputs: { keys: ["q"], fresh: true } }
        : { permissions: { keys: ["p"], fresh: true } };
      await f.put(metadata({ id: childID, parentID, activity }));
    }
    await f.stop(
      11,
      "succeeded",
      blocker === "question"
        ? { inputs: { keys: ["q"], fresh: true } }
        : blocker === "permission"
        ? { permissions: { keys: ["p"], fresh: true } }
        : {},
    );
    assertEquals(f.posted, []);
    assertEquals(f.record()?.value.pendingPing, undefined);
    await f.put(metadata({ id: childID, parentID }));
    await f.stop(11);
    assertEquals(f.posted, []);
    assertEquals(f.record()?.value.handledTerminal, 10);
    await f.stop(12);
    await f.delivered(12);
    assertEquals(f.posted.length, 1);
    assertEquals(f.errors, []);
  });
}

test("built-in Worker: interrupted consumes quiet without ping; failed and absent-outcome shell do not consume", async () => {
  for (const kind of ["interrupted", "failed", "shell"] as const) {
    await using f = await babysitterFixture();
    await f.toggle(true);
    await f.stop(11);
    await f.delivered(11);
    await f.runPrompt();
    if (kind === "shell") {
      await f.stop(12, "succeeded", { outcome: undefined });
    } else await f.stop(12, kind);
    assertEquals(f.posted.length, 1);
    assertEquals(
      f.record()?.value.quietTerminal,
      kind === "interrupted" ? 12 : undefined,
    );
    await f.stop(13);
    if (kind === "interrupted") {
      await f.delivered(13);
      assertEquals(f.posted.length, 2);
    } else {
      assertEquals(f.posted.length, 1);
      assertEquals(f.record()?.value.quietTerminal, 13);
      await f.stop(14);
      await f.delivered(14);
    }
    assertEquals(f.errors, []);
  }
});

test("built-in Worker: Off expires an admitted in-flight automation row, clears metadata, and stays Off", async () => {
  await using f = await babysitterFixture({ startLedger: false });
  await f.toggle(true);
  await f.stop(11);
  const effect = f.feature.policy.latestEffect(
    "builtin",
    "session-babysitter",
    parentID,
  )!;
  assert(effect);
  assertEquals(
    f.store.get(parentID, effect.messageID)!.state.phase,
    "admitted",
  );
  assertEquals(f.record()?.value.pendingPing?.terminal, 11);
  await f.toggle(false);
  assertEquals(f.store.get(parentID, effect.messageID)!.state, {
    phase: "withdrawn",
    by: "expired",
  });
  assertEquals(f.store.get(parentID, effect.messageID)!.payloadRef, null);
  assertEquals(f.record()?.value.pendingPing, undefined);
  assertEquals(f.record()?.value.ping, undefined);
  assertEquals(f.feature.controls(parentID).controls[0].on, false);
  assertEquals(f.feature.controls(parentID).controls[0].lastPingAt, undefined);
  f.startLedger();
  await f.stop(12);
  assertEquals(f.posted, []);
  assertEquals(f.errors, []);
});

test("built-in Worker: Off during a native handoff fences POST, expires the undelivered row, and cannot rearm", async () => {
  await using f = await babysitterFixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.native.capabilities.prompt!.prompt = async (input, operation) => {
    assert(operation);
    await operation.beforeEffect();
    entered.resolve();
    await release.promise;
    await operation.beforePrompt?.();
    f.posted.push(input);
    return { messageID: input.messageID!, state: "queued" };
  };
  try {
    await f.toggle(true);
    await f.stop(11);
    await bounded("native handoff entered", entered.promise);
    const effect = f.feature.policy.latestEffect(
      "builtin",
      "session-babysitter",
      parentID,
    )!;
    assertEquals(
      f.store.get(parentID, effect.messageID)!.state.phase,
      "handed",
    );
    await f.toggle(false);
    release.resolve();
    await until(
      () =>
        f.store.get(parentID, effect.messageID)!.state.phase === "withdrawn" &&
        !f.ledger.hasPending(parentID),
      f.evidence,
    );
    await f.feature.bridge.idle();
    assertEquals(f.posted, []);
    assertEquals(f.record()?.value.pendingPing, undefined);
    assertEquals(f.record()?.value.ping, undefined);
    assertEquals(f.feature.controls(parentID).controls[0].on, false);
    assertEquals(
      f.feature.controls(parentID).controls[0].lastPingAt,
      undefined,
    );
    assertEquals(f.errors, []);
  } finally {
    release.resolve();
  }
});

test("built-in Worker: persisted DB survives full restart, historical replay is quiet, next live dot retains cooldown", async () => {
  const root = await tempDir("babysitter-restart-");
  const first = await babysitterFixture({ root });
  let pingAt: number | undefined;
  try {
    await first.toggle(true);
    await first.stop(11);
    await first.delivered(11);
    pingAt = first.record()?.value.ping?.at;
    await first.runPrompt();
  } finally {
    await first.close();
  }
  await using f = await babysitterFixture({
    root,
    initial: [
      metadata({
        activity: {
          terminal: 11,
          outcome: "succeeded",
          terminalOrigin: "historical",
          completion: { pending: [], confirmed: 11 },
        },
      }),
    ],
  });
  assertEquals(f.feature.controls(parentID).controls[0].on, true);
  assertEquals(f.record()?.value.ping?.at, pingAt);
  assertEquals(f.feature.controls(parentID).controls[0].lastPingAt, pingAt);
  assertEquals(f.posted, []);
  await f.put(
    metadata({
      activity: {
        terminal: 11,
        outcome: "succeeded",
        terminalOrigin: "historical",
        completion: { pending: [], confirmed: 11 },
      },
    }),
  );
  assertEquals(f.posted, []);
  f.clock(pingAt! + 1);
  await f.stop(12);
  assertEquals(f.posted, []);
  assertEquals(f.record()?.value.quietTerminal, 12);
  await f.stop(13);
  await f.delivered(13);
  assertEquals(f.posted.length, 1);
  assertEquals(f.errors, []);
});

test("built-in Worker: restart expires an undelivered ping and reconcile clears pending without fabricating cooldown", async () => {
  const root = await tempDir("babysitter-pending-restart-");
  const first = await babysitterFixture({ root, startLedger: false });
  let messageID: string;
  try {
    await first.toggle(true);
    await first.stop(11);
    assertEquals(first.record()?.value.pendingPing?.terminal, 11);
    messageID = first.feature.policy.latestEffect(
      "builtin",
      "session-babysitter",
      parentID,
    )!.messageID;
  } finally {
    await first.close();
  }
  await using f = await babysitterFixture({
    root,
    initial: [
      metadata({
        activity: {
          terminal: 11,
          outcome: "succeeded",
          terminalOrigin: "historical",
          completion: { pending: [], confirmed: 11 },
        },
      }),
    ],
  });
  assertEquals(f.store.get(parentID, messageID)!.state, {
    phase: "withdrawn",
    by: "expired",
  });
  assertEquals(f.record()?.value.pendingPing, undefined);
  assertEquals(f.record()?.value.ping, undefined);
  assertEquals(f.record()?.value.handledTerminal, 11);
  assertEquals(f.feature.controls(parentID).controls[0].lastPingAt, undefined);
  assertEquals(f.posted, []);
  await f.stop(12);
  await f.delivered(12);
  assertEquals(f.posted.length, 1);
  assertEquals(f.errors, []);
});

test("built-in Worker: unapproved same-ID folder is inert, explicit approval switches trust domain and separates KV", async () => {
  const root = await tempDir("babysitter-override-");
  const directory = join(root, "state", "plugins", "session-babysitter");
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify(manifest),
  );
  await Deno.writeTextFile(
    join(directory, "service.js"),
    `
export function activate(ctx) {
  ctx.hooks.on("control.changed", async function changed(event) {
    await ctx.sessionData.set(event.sessionID, { userOnly: true });
  });
}`,
  );
  await using f = await babysitterFixture({ root });
  let catalog = f.feature.snapshotCatalog();
  assert(catalog.userPluginsAllowed);
  assertEquals(
    catalog.plugins.filter((p) => p.pluginId === "session-babysitter").map((
      p,
    ) => [p.source, p.enabled, p.paused]),
    [[
      "builtin",
      true,
      false,
    ], ["user", false, false]],
  );
  assertEquals(
    f.feature.host.statuses().filter((p) => p.pluginId === "session-babysitter")
      .map((p) => p.source),
    ["builtin"],
  );
  await f.toggle(true);
  await f.stop(11);
  await f.delivered(11);
  const builtin = f.record();
  assert(builtin?.value.ping);
  assertEquals(f.record("user"), undefined);
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "session-babysitter",
    enabled: true,
  });
  await f.ready();
  catalog = f.feature.snapshotCatalog();
  assertEquals(
    catalog.plugins.find((plugin) =>
      plugin.source === "builtin" && plugin.pluginId === "session-babysitter"
    )?.paused,
    true,
  );
  assertMatch(
    f.feature.policy.policy("user", "session-babysitter")!.approvedDigest!,
    /^[a-f0-9]{64}$/,
  );
  assertEquals(
    f.feature.host.statuses().filter((p) => p.pluginId === "session-babysitter")
      .map((p) => p.source),
    ["user"],
  );
  await f.toggle(true, "user");
  assertEquals(f.record("user")?.value as unknown, { userOnly: true });
  assertEquals(f.record(), builtin);
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "session-babysitter",
    enabled: false,
  });
  await f.ready();
  assertEquals(
    f.feature.host.statuses().filter((p) => p.pluginId === "session-babysitter")
      .map((p) => p.source),
    ["builtin"],
  );
  assertEquals(f.record(), builtin);
  assertEquals(f.errors, []);
});
