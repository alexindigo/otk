// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  planStartupHistory,
  publishAcknowledgedStartupHistory,
} from "../../../core/storage/startup-history-plan.ts";

Deno.test("unchanged history skips writes and still rejects ownership conflicts", function skipsWarmWrite() {
  const command = {
    instance: "host",
    firstSeen: 1,
    rows: [{ id: "present", terminal: 3 }, {
      id: "child",
      parentID: "foreign",
      terminal: 4,
    }],
  };
  const current = (id: string) =>
    id === "present" ? "host" : id === "foreign" ? "peer" : undefined;
  assertEquals(planStartupHistory(command, current, () => 3), {
    type: "unchanged",
    value: {
      accepted: [0],
      claimed: [],
      conflicts: [{ id: "foreign", owner: "peer" }],
      terminals: [],
    },
  });
  assertEquals(planStartupHistory(command, current, () => 2), {
    type: "commit",
    command,
  });
});

Deno.test("history does not publish a failed or retired commit", async function noFailedHistoryPublication() {
  const command = { instance: "host", firstSeen: 1, rows: [{ id: "child" }] };
  const never = () => {
    throw new Error("unexpected publication");
  };
  await assertRejects(
    () =>
      publishAcknowledgedStartupHistory(command, {
        owner: () => undefined,
        terminal: () => 0,
        write: () => Promise.reject(new Error("commit failed")),
        active: () => true,
        publish: never,
      }),
    Error,
    "commit failed",
  );
  let active = true;
  await publishAcknowledgedStartupHistory(command, {
    owner: () => undefined,
    terminal: () => 0,
    async write() {
      await Promise.resolve();
      active = false;
      return {
        value: {
          accepted: [0],
          claimed: ["child"],
          conflicts: [],
          terminals: [],
        },
        timing: { workerMs: 3, commitMs: 2 },
      };
    },
    active: () => active,
    publish: never,
  });
});

Deno.test("missing parent forces a revalidated writer transaction", function parentMustBeOwned() {
  const command = {
    instance: "host",
    firstSeen: 1,
    rows: [{ id: "child", parentID: "parent" }],
  };
  assertEquals(
    planStartupHistory(
      command,
      (id) => id === "child" ? "host" : undefined,
      () => 0,
    ),
    {
      type: "commit",
      command,
    },
  );
});
