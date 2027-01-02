// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createLiveWork } from "../live-work.ts";
import * as work from "../live-work.ts";
import {
  createEntityStateStore,
  lamp,
  presentedEntity,
  resolveSubagentsTaskKey,
  sessionComposerLink,
  sessionTaskKey,
  taskHelpers,
} from "../entity-state.ts";
import type {
  EntityState,
  HelperDisposition,
  TaskHelpers,
} from "@otk/protocol";

const helpers: TaskHelpers = {
  ids: ["helper"],
  counts: { running: 0, needsYou: 0, finished: 1 },
  lamps: {
    all: { state: "finished" },
    groups: {
      running: { state: "none" },
      needsYou: { state: "none" },
      finished: { state: "finished" },
    },
  },
};
const counts = { blocked: 0, finished: 1, unseen: 1, working: 0 };

Deno.test("helper clock selects one timestamp for the published disposition", () => {
  const entity = (
    helper: HelperDisposition,
    waitingSince?: number,
  ): EntityState => ({
    kind: "session",
    id: "helper",
    state: "working",
    previous: "none",
    counts,
    terminal: 120_000,
    evidence: {
      helper,
      work: true,
      permissions: 0,
      questions: 0,
      descendants: counts,
      ...(waitingSince === undefined ? {} : { waitingSince }),
      run: { startedAt: 60_000, endedAt: 120_000 },
    },
  });
  const now = 240_000;
  assertEquals(work.helperClock(entity("running"), now)?.time.text, "1m");
  assertEquals(
    work.helperClock(entity("finished"), now)?.time.spoken,
    "2 minutes ago",
  );
  assertEquals(
    work.helperClock(entity("needsYou", 210_000), now)?.time.text,
    "30s",
  );
  assertEquals(work.helperClock(entity("needsYou"), now), undefined);
});

function shellHelper(
  items: NonNullable<EntityState["shells"]>["items"],
): EntityState {
  return {
    kind: "session",
    id: "helper",
    state: "working",
    previous: "none",
    counts,
    shells: { state: "working", count: items.length, items },
    evidence: {
      helper: "running",
      work: true,
      permissions: 0,
      questions: 0,
      descendants: counts,
    },
  };
}

Deno.test("helper shell summary shares oldest clocks and command previews across its fresh shell inventory", () => {
  assertEquals(work.helperShellSummary(undefined), undefined);
  assertEquals(work.helperShellSummary(shellHelper([])), undefined);
  const shell = {
    id: "a",
    label: "Shell",
    title: "A",
    command: "python3 a.py",
    startedAt: 60_000,
    stalledSince: 100_000,
  };
  const entity = shellHelper([
    {
      ...shell,
      id: "b",
      command: "python3 b.py",
      startedAt: 90_000,
      stalledSince: 120_000,
    },
    shell,
    { ...shell, id: "duplicate", startedAt: NaN, stalledSince: NaN },
  ]);
  assertEquals(work.helperShellSummary(entity), {
    startedAt: 60_000,
    command: "python3 b.py\npython3 a.py",
    stalledSince: 100_000,
  });
  assertEquals(
    work.helperShellSummary(
      shellHelper([{ id: "unknown", label: "Shell", title: "Unknown" }]),
    ),
    {
      startedAt: undefined,
      command: undefined,
      stalledSince: undefined,
    },
  );
});

Deno.test("shell-only running helpers report real elapsed time, falling back to aggregate start evidence", () => {
  const entity = shellHelper([{
    id: "a",
    label: "Shell",
    title: "A",
    command: "python3 a.py",
    startedAt: 60_000,
    stalledSince: 90_000,
  }]);
  assertEquals(work.helperClock(entity, 240_000)?.time.text, "3m");
  assertEquals(work.helperClock(entity, 240_000)?.ago, false);
  assertEquals(
    work.helperClock(
      { ...entity, shells: undefined, runStartedAt: 120_000 },
      240_000,
    )?.time.text,
    "2m",
  );
  assertEquals(
    work.helperClock({
      ...entity,
      evidence: { ...entity.evidence!, run: { startedAt: 180_000 } },
    }, 240_000)?.time.text,
    "1m",
  );
  assertEquals(work.helperClock(shellHelper([]), 240_000), undefined);
});

Deno.test("shell clocks never replace the published waiting or finished helper disposition", () => {
  const entity = shellHelper([{
    id: "a",
    label: "Shell",
    title: "A",
    startedAt: 60_000,
  }]);
  const waiting = {
    ...entity,
    evidence: {
      ...entity.evidence!,
      helper: "needsYou" as const,
      waitingSince: 210_000,
    },
  };
  assertEquals(work.helperClock(waiting, 240_000)?.time.text, "30s");
  assertEquals(
    work.helperClock({
      ...waiting,
      evidence: { ...waiting.evidence, waitingSince: undefined },
    }, 240_000),
    undefined,
  );
  assertEquals(
    work.helperClock({
      ...entity,
      terminal: 180_000,
      evidence: { ...entity.evidence!, helper: "finished" },
    }, 240_000)?.time.spoken,
    "1 minute ago",
  );
});

Deno.test("live-work helper counts omit zero and agree with their verbs", () => {
  assertEquals(
    work.helperCountsLabel({ running: 4, needsYou: 3, finished: 221 }),
    "3 need you, 221 finished, 4 running", // D78
  );
  const blocked = { running: 0, needsYou: 1, finished: 2 };
  assertEquals(
    work.helperCountsLabel(blocked),
    "1 needs you, 2 finished",
  );
  assertEquals(
    work.helperCountsLabel({ running: 0, needsYou: 0, finished: 0 }),
    "",
  );
});

Deno.test("composer link and helper lamp read separate published scopes", () => {
  const store = createEntityStateStore({
    read: () => ({
      "task:root": { ...presentedEntity("task", "root", "working"), helpers },
      "session:root": {
        ...presentedEntity("session", "root", "working"),
        composerLink: "running",
      },
    }),
  });
  const roster = taskHelpers(store, "task:root");
  assertEquals(lamp(roster?.lamps?.all), "finished");
  assertEquals(sessionComposerLink(store, "root"), "running");
  assertEquals(sessionComposerLink(store, "missing"), "none");
  store.stale(true);
  assertEquals(sessionComposerLink(store, "root"), "none");
});

Deno.test("sessionTaskKey and resolveSubagentsTaskKey prefer server taskKey and respect staleness", () => {
  const serverTaskKey = "task:task/main-checkout-task";
  const store = createEntityStateStore({
    read: () => ({
      [serverTaskKey]: {
        ...presentedEntity("task", "task/main-checkout-task", "working"),
        helpers,
      },
      "session:root": {
        ...presentedEntity("session", "root", "none"),
        composerLink: "running",
        taskKey: serverTaskKey,
      },
      "session:untagged": presentedEntity("session", "untagged", "none"),
    }),
  });
  assertEquals(sessionTaskKey(store, "root"), serverTaskKey);
  assertEquals(sessionTaskKey(store, "untagged"), undefined);
  assertEquals(sessionTaskKey(store, "missing"), undefined);
  assertEquals(sessionTaskKey(undefined, "root"), undefined);

  assertEquals(
    resolveSubagentsTaskKey(store, "root", "task:session/root"),
    serverTaskKey,
  );
  assertEquals(resolveSubagentsTaskKey(store, "root"), serverTaskKey);
  assertEquals(
    taskHelpers(
      store,
      resolveSubagentsTaskKey(store, "root", "task:session/root"),
    ),
    helpers,
  );
  assertEquals(
    resolveSubagentsTaskKey(store, "untagged", "task:session/untagged"),
    "task:session/untagged",
  );
  assertEquals(resolveSubagentsTaskKey(store, "untagged"), undefined);
  assertEquals(
    resolveSubagentsTaskKey(undefined, "root", "task:session/root"),
    "task:session/root",
  );

  store.stale(true);
  assertEquals(sessionTaskKey(store, "root"), undefined);
  assertEquals(
    resolveSubagentsTaskKey(store, "root", "task:session/root"),
    "task:session/root",
  );
  assertEquals(resolveSubagentsTaskKey(store, "root"), undefined);
});

Deno.test("live-work stop capability and admission survive presentation replacement", async () => {
  let finish!: () => void, calls = 0;
  const item = {
    id: "h",
    sessionID: "h",
    kind: "helper" as const,
    label: "Helper",
    title: "Work",
  };
  const shell = { ...item, kind: "shell" as const };
  let shellSupported = false;
  const stopShell = (id: string) => {
    assertEquals(id, "h");
    calls++;
    return Promise.resolve();
  };
  const owner = createLiveWork({
    items: () => [item, shell],
    stopHelper: () => async (id) => {
      assertEquals(id, "h");
      calls++;
      await new Promise<void>((resolve) => finish = resolve);
    },
    stopShell: () => shellSupported ? stopShell : undefined,
  });
  assertEquals(owner.canStop("shell/h"), false);
  assertEquals(owner.canStop("helper/h"), true);
  shellSupported = true;
  assertEquals(owner.canStop("shell/h"), true);
  assertEquals(owner.canStop("shell/absent"), false);
  const first = owner.stop("helper/h"), second = owner.stop("helper/h");
  assertEquals(first, second);
  await Promise.resolve();
  assertEquals(calls, 1);
  assertEquals(owner.stopping("helper/h"), true);
  const shellStop = owner.stop("shell/h");
  assertEquals(shellStop, owner.stop("shell/h"));
  await shellStop;
  assertEquals(calls, 2);
  assertEquals(owner.stopping("helper/h"), true);
  assertEquals(owner.stopping("shell/h"), false);
  finish();
  await first;
  assertEquals(owner.stopping("helper/h"), false);
});
