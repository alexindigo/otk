// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createToolDetails } from "@otk/client";
import type { Message, Part } from "@otk/protocol";
import { createEffect, createMemo, createRoot, flush } from "solid-js";
import {
  failedToolDetailOwners,
  useToolDetailOwners,
} from "../features/tool-detail-bindings.ts";

async function verifyFailedToolDetailOwnersReactivity() {
  const collapsedPart: Part = {
    kind: "tool",
    id: "p-fail",
    call: {
      tool: "bash",
      callID: "c-fail",
      status: "completed",
      command: "deno test",
      output: "",
      collapsed: true,
      detailBytes: 2048,
      time: { start: 1, end: 2 },
    },
  };
  const hydratedPart: Part = {
    kind: "tool",
    id: "p-fail",
    call: {
      tool: "bash",
      callID: "c-fail",
      status: "completed",
      command: "deno test",
      output: "recovered output",
      time: { start: 1, end: 2 },
    },
  };
  const messages: Record<string, Message> = {
    m1: {
      id: "m1",
      sessionID: "s1",
      role: "assistant",
      agent: "build",
      model: { provider: "p", model: "m" },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      time: { created: 1, completed: 2 },
      parts: [collapsedPart],
    },
  };
  const pending: {
    resolve(value: { part: Part }): void;
    reject(error: unknown): void;
  }[] = [];
  const details = createToolDetails({
    messages: () => messages,
    limit: 16,
    load: () =>
      new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
    flush();
  };

  let dispose!: () => void;
  let owner!: ReturnType<typeof details.get>;
  let failed!: () => ReturnType<typeof failedToolDetailOwners>;
  let states!: ReturnType<typeof useToolDetailOwners>;
  const observedFailedCounts: number[] = [];

  createRoot((cleanup) => {
    dispose = cleanup;
    owner = details.get("m1", "p-fail");
    const owners = () => [owner];
    states = useToolDetailOwners(owners, () => true);
    failed = createMemo(() => failedToolDetailOwners(owners(), states()));
    const failedCount = createMemo(() => failed().length);
    createEffect(failedCount, (count) => {
      observedFailedCounts.push(count);
    });
  });

  try {
    flush();
    await settle();
    assertEquals(pending.length, 1);
    assertEquals(failed(), []);
    assertEquals(observedFailedCounts, [0]);

    // Async rejection updates detailStates() and notifies failedOwners() without changing owners().
    pending[0].reject(new Error("offline"));
    await settle();
    assertEquals(failed(), [owner]);
    assertEquals(states().map((s) => s.state), ["failed"]);
    assertEquals(observedFailedCounts, [0, 1]);

    // Retrying clears failedOwners() while loading, and resolving keeps it empty.
    owner.retry();
    await settle();
    assertEquals(pending.length, 2);
    assertEquals(failed(), []);
    assertEquals(states().map((s) => s.state), ["loading"]);
    assertEquals(observedFailedCounts, [0, 1, 0]);

    pending[1].resolve({ part: hydratedPart });
    await settle();
    assertEquals(failed(), []);
    assertEquals(states().map((s) => s.state), ["ready"]);
    assertEquals(observedFailedCounts, [0, 1, 0]);
  } finally {
    dispose();
    details.stop();
  }
}

if (import.meta.main) {
  await verifyFailedToolDetailOwnersReactivity();
} else {
  Deno.test("failedToolDetailOwners reactively tracks async failure and retry recovery via useToolDetailOwners", async () => {
    // Exercise Solid's client reactivity; its default Deno export is for SSR.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
