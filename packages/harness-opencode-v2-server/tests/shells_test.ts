// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { ActionOperation } from "../native-operation.ts";
import { V2Client } from "../client.ts";
import { parkedShellResult, V2Shells } from "../shells.ts";
import type { RunningShell } from "../shells.ts";
import type {
  ShellEnvironmentProbe,
  ShellProbeResult,
} from "../shell-liveness.ts";

Deno.test("user shell records park while model shell jobs queue a native continuation", () => {
  const result = (metadata: Record<string, unknown>) => ({
    type: "synthetic",
    delivery: "steer",
    payload: { metadata },
  });
  const shell = { source: "shell", shellID: "sh_a", state: "completed" };
  assertEquals(parkedShellResult(result(shell)), true);
  assertEquals(
    parkedShellResult(result({ source: "shell", state: "error" })),
    true,
  );
  assertEquals(parkedShellResult(result({ ...shell, jobID: "job_a" })), false);
  assertEquals(parkedShellResult(result({ source: "subagent" })), false);
  assertEquals(parkedShellResult({ ...result(shell), type: "user" }), false);
});

function info(id: string, sessionID = "ses_owner") {
  return {
    id,
    status: "running",
    command: "printf hello",
    metadata: { sessionID },
    time: { started: 1 },
  };
}
Deno.test("generic shell exits and deletions retire work without session completion evidence", () => {
  for (const type of ["shell.exited", "shell.deleted"]) {
    const owner = new V2Shells();
    owner.event({
      type: "shell.created",
      location: { directory: "/repo" },
      data: { info: info("sh_automation") },
    });
    assertEquals(owner.busy("ses_owner"), true);
    assertEquals(
      owner.event({
        type,
        created: 1798585276831,
        data: { id: "sh_automation" },
      }),
      { sessionID: "ses_owner" },
    );
    assertEquals(owner.busy("ses_owner"), false);
    assertEquals(owner.terminals("ses_owner"), ["sh_automation"]);
  }
});

Deno.test("V2 shell activity is per running identity, deduplicated and independent of transcript leases", () => {
  const owner = new V2Shells(), location = { directory: "/repo" };
  owner.event({
    type: "shell.created",
    location,
    data: { info: info("sh_a") },
  });
  owner.event({
    type: "session.shell.started",
    location,
    data: { shell: info("sh_a") },
  });
  owner.event({
    type: "shell.created",
    location,
    data: { info: info("sh_b") },
  });
  assertEquals(owner.sessions(), ["ses_owner"]);
  assertEquals(owner.items("ses_owner"), [
    {
      id: "sh_a",
      kind: "shell",
      label: "Shell",
      title: "printf hello",
      startedAt: 1,
      command: "printf hello",
    },
    {
      id: "sh_b",
      kind: "shell",
      label: "Shell",
      title: "printf hello",
      startedAt: 1,
      command: "printf hello",
    },
  ]);
  assertEquals(owner.items("ses_unrelated"), []);
  owner.event({ type: "shell.exited", data: { id: "sh_a" } });
  assertEquals(owner.busy("ses_owner"), true);
  owner.event({ type: "shell.deleted", data: { id: "sh_b" } });
  assertEquals(owner.busy("ses_owner"), false);
  assertEquals(
    owner.event({ type: "session.shell.ended", data: { shell: info("sh_a") } }),
    undefined,
  );
});
Deno.test("V2 shell interruption discovers current and original locations, excludes unrelated work and fences each mutation", async () => {
  const owner = new V2Shells(), removed: string[] = [];
  const order: string[] = [];
  owner.event({
    type: "shell.created",
    location: { directory: "/original" },
    data: { info: info("sh_original") },
  });
  const client = new V2Client(
    { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
    1000,
    new AbortController().signal,
    (input, init) => {
      const url = new URL(String(input));
      order.push(url.pathname);
      if (url.pathname === "/api/session/ses_owner") {
        return Promise.resolve(
          Response.json({ data: { location: { directory: "/current" } } }),
        );
      }
      if (url.pathname === "/api/shell") {
        return Promise.resolve(
          Response.json({
            data: [
              info(
                url.searchParams.get("location[directory]") === "/original"
                  ? "sh_original"
                  : "sh_current",
              ),
              info("sh_unrelated", "ses_other"),
              info("sh_child", "ses_child"),
            ],
          }),
        );
      }
      if (url.pathname.endsWith("/interrupt")) {
        return Promise.resolve(Response.json({ interrupted: false }));
      }
      if (init?.method === "DELETE") {
        removed.push(url.pathname.split("/").at(-1)!);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    },
  );
  let fences = 0;
  await owner.interrupt(client, "opcv2-ses_owner", {
    signal: new AbortController().signal,
    beforeEffect: () => {
      fences++;
      return Promise.resolve();
    },
  } as unknown as ActionOperation);
  assertEquals(removed, ["sh_current", "sh_original"]);
  assertEquals(order[0], "/api/session/ses_owner/interrupt");
  assertEquals(order.includes("/api/session/ses_child/interrupt"), false);
  assertEquals(fences, 3);
  assertEquals(owner.busy("ses_other"), false);
});
Deno.test("failed shell inventory cannot erase last-good running activity", async () => {
  const owner = new V2Shells();
  owner.event({
    type: "shell.created",
    location: { directory: "/repo" },
    data: { info: info("sh_retained") },
  });
  const client = new V2Client(
    { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
    1000,
    new AbortController().signal,
    () => Promise.reject(new TypeError("offline")),
  );
  await assertRejects(
    () => owner.snapshot(client, [{ directory: "/repo" }], client.signal),
    OperationFailure,
  );
  assertEquals(owner.busy("ses_owner"), true);
});

Deno.test("V2 translates an exact native shell-not-found response as a definite rejection", async () => {
  const owner = new V2Shells();
  owner.event({
    type: "shell.created",
    location: { directory: "/repo" },
    data: { info: info("sh_ended") },
  });
  const client = new V2Client(
    { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
    1000,
    new AbortController().signal,
    () =>
      Promise.resolve(Response.json({
        _tag: "ShellNotFoundError",
        id: "sh_ended",
        message: "Shell command not found: sh_ended",
      }, { status: 404 })),
  );
  const error = await assertRejects(
    () => owner.terminate(client, "opcv2-ses_owner", "sh_ended"),
    OperationFailure,
  );
  assertEquals([error.outcome, error.code], ["rejected", "shell-not-running"]);
});

const ownedSession = "opcv2-ses_owner", targetShell = "sh_target";
const candidate = { directory: "/current" };
const original = { directory: "/original" };

function shellLookupFixture(
  reply: () => Response | Promise<Response>,
  observeOriginal = false,
) {
  const owner = new V2Shells();
  if (observeOriginal) {
    owner.event({
      type: "shell.created",
      location: original,
      data: { info: info(targetShell) },
    });
  }
  const generation = new AbortController(), lifetime = new AbortController();
  const calls: string[][] = [];
  const client = new V2Client(
    { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
    1000,
    generation.signal,
    async (input, init) => {
      const url = new URL(String(input));
      calls.push([init?.method ?? "GET", url.pathname, url.search]);
      if (url.pathname === "/api/session/ses_owner") {
        return Response.json({
          data: { id: "ses_owner", location: candidate },
        });
      }
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return await reply();
    },
    undefined,
    undefined,
    lifetime.signal,
  );
  const operation = {
    signal: lifetime.signal,
    beforeEffect: () => {
      calls.push(["fence"]);
      return Promise.resolve();
    },
  } as ActionOperation;
  return { owner, client, calls, generation, operation };
}

function exactShellCall(directory: string, method = "GET"): string[] {
  return [
    method,
    `/api/shell/${targetShell}`,
    `?${new URLSearchParams({ "location[directory]": directory })}`,
  ];
}

for (const known of [false, true]) {
  Deno.test(`V2 stop uses one fenced DELETE for the exact running owner (known original: ${known})`, async () => {
    const location = known ? original : candidate;
    const { owner, client, calls, operation } = shellLookupFixture(
      () => Response.json({ location, data: info(targetShell) }),
      known,
    );
    await owner.terminate(client, ownedSession, targetShell, operation);
    assertEquals(calls, [
      ...(!known ? [["GET", "/api/session/ses_owner", ""]] : []),
      exactShellCall(location.directory),
      ["fence"],
      exactShellCall(location.directory, "DELETE"),
    ]);
  });
}

function shellNotFound() {
  return Response.json({
    _tag: "ShellNotFoundError",
    id: targetShell,
    message: `Shell command not found: ${targetShell}`,
  }, { status: 404 });
}

Deno.test("V2 typed absence authorizes no DELETE only at the exact original location", async () => {
  const { owner, client, calls, operation } = shellLookupFixture(
    shellNotFound,
    true,
  );
  assertEquals(
    await owner.lookupOwner(client, ownedSession, targetShell),
    "absent",
  );
  const failure = await assertRejects(
    () => owner.terminate(client, ownedSession, targetShell, operation),
    OperationFailure,
  );
  assertEquals([failure.outcome, failure.code], [
    "rejected",
    "shell-not-running",
  ]);
  assertEquals(calls, [
    exactShellCall("/original"),
    exactShellCall("/original"),
  ]);
});

for (
  const result of [
    "foreign",
    "wrong-location",
    "moved",
    "404",
    "offline",
    "generation",
  ] as const
) {
  Deno.test(`V2 stop does not fence or DELETE without a valid running owner (${result})`, async () => {
    const native = shellLookupFixture(() => {
      if (result === "moved") return shellNotFound();
      if (result === "404") {
        return Response.json({ message: "Missing" }, { status: 404 });
      }
      if (result === "offline") throw new TypeError("offline");
      if (result === "generation") native.generation.abort();
      return Response.json({
        location: result === "wrong-location" ? original : candidate,
        data: info(
          targetShell,
          result === "foreign" ? "ses_other" : "ses_owner",
        ),
      });
    });
    const { owner, client, calls, operation } = native;
    const failure = await assertRejects(
      () => owner.terminate(client, ownedSession, targetShell, operation),
      OperationFailure,
    );
    assertEquals(
      failure.code,
      result === "foreign" || result === "moved" || result === "wrong-location"
        ? "native.rejected"
        : "native.unavailable",
    );
    assertEquals(calls, [
      ["GET", "/api/session/ses_owner", ""],
      exactShellCall("/current"),
    ]);
  });
}

Deno.test("V2 read-only stop recovery leaves a running shell untouched", async () => {
  const { owner, client, calls } = shellLookupFixture(() =>
    Response.json({ location: candidate, data: info(targetShell) })
  );
  assertEquals(
    await owner.lookupOwner(client, ownedSession, targetShell),
    "present",
  );
  assertEquals(calls, [
    ["GET", "/api/session/ses_owner", ""],
    exactShellCall("/current"),
  ]);
});

function reviewFixture() {
  const owner = new V2Shells();
  const row: RunningShell = {
    id: "sh_review",
    sessionID: "ses_owner",
    location: original,
    started: 100,
    pid: 123,
    file: "/output/job.out",
    command: "python3 job.py",
  };
  owner.replace([row]);
  const removed: string[] = [];
  const controller = new AbortController();
  const client = new V2Client(
    serviceForReview(),
    1000,
    controller.signal,
    (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "DELETE") {
        removed.push(url.pathname);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(Response.json({ data: [info(row.id)] }));
    },
  );
  function review(result: ShellProbeResult | undefined, options: {
    now?: number;
    sessionRunning?: boolean;
    current?: () => boolean;
    probe?: ShellEnvironmentProbe;
    signal?: AbortSignal;
  } = {}) {
    return owner.reconcile(
      client,
      options.signal ?? controller.signal,
      options.current ?? (() => true),
      "activity",
      {
        probe: options.probe ??
          (() => Promise.resolve(new Map(result ? [[row.id, result]] : []))),
        service: client.service,
        sessionRunning: () => options.sessionRunning ?? false,
        now: options.now ?? 1_000_000,
      },
    );
  }
  return { owner, row, client, removed, controller, review };
}

function serviceForReview() {
  return {
    endpoint: { url: "http://localhost:4000" },
    pid: 1,
    version: "2.5.1",
  };
}

Deno.test("shell reconciliation retires only proven dead PIDs through a bounded effect", async () => {
  for (
    const process of [
      { exists: false },
      { exists: true, state: "Z" },
      { exists: true, startTimeMs: 100_000 },
    ]
  ) {
    const f = reviewFixture();
    const bounded = f.client.boundedEffect.bind(f.client);
    let deadline: number | undefined, signal: AbortSignal | undefined;
    f.client.boundedEffect = (run, timeout, operation) => {
      deadline = timeout;
      signal = operation?.signal;
      return bounded(run, timeout, operation);
    };
    assertEquals(await f.review({ process }), new Set(["ses_owner"]));
    assertEquals(f.removed, ["/api/shell/sh_review"]);
    assertEquals(deadline, 5_000);
    assertEquals(signal, f.controller.signal);
    assertEquals(f.owner.busy("ses_owner"), false);
    assertEquals(f.owner.terminals("ses_owner"), ["sh_review"]);
  }
  for (
    const result of [undefined, {
      process: { exists: true, state: "S", startTimeMs: 100 },
    }]
  ) {
    const f = reviewFixture();
    assertEquals(await f.review(result), new Set());
    assertEquals(f.owner.busy("ses_owner"), true);
    assertEquals(f.removed, []);
  }
});

Deno.test("dead-shell cleanup ignores native failure but never mutates after lost generation, abort or replacement", async () => {
  for (const during of ["current", "replace", "abort", "error"] as const) {
    const f = reviewFixture();
    let current = true;
    const entered = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    f.client.boundedEffect = async () => {
      entered.resolve();
      await finish.promise;
      throw new Error("best effort");
    };
    const review = f.review({ process: { exists: false } }, {
      current: () => current,
    });
    await entered.promise;
    if (during === "current") current = false;
    if (during === "replace") f.owner.replace([{ ...f.row, started: 200 }]);
    if (during === "abort") f.controller.abort();
    finish.resolve();
    assertEquals(
      await review,
      new Set(during === "error" ? ["ses_owner"] : []),
    );
    assertEquals(f.owner.busy("ses_owner"), during !== "error");
    assertEquals(
      f.owner.terminals("ses_owner"),
      during === "error" ? ["sh_review"] : [],
    );
  }
});

Deno.test("shell probe results cannot mutate replaced identities or obsolete generations", async () => {
  for (const during of ["current", "replace"]) {
    const f = reviewFixture();
    let current = true;
    await f.review(undefined, {
      current: () => current,
      probe: () => {
        if (during === "current") current = false;
        else f.owner.replace([f.row]);
        return Promise.resolve(
          new Map([[f.row.id, { process: { exists: false } }]]),
        );
      },
    });
    assertEquals(f.owner.busy("ses_owner"), true);
    assertEquals(f.removed, []);
  }
});

Deno.test("shell stall tracking is restart-safe, reconnect-stable, and never kills live stagnant work", async () => {
  const f = reviewFixture();
  const result = {
    process: { exists: true },
    file: { exists: true, size: 10, mtimeMs: 100 },
  };
  assertEquals(await f.review(result), new Set(["ses_owner"]));
  assertEquals(f.owner.items("ses_owner")[0].stalledSince, 100);
  f.owner.replace([{ ...f.row }]);
  assertEquals(f.owner.items("ses_owner")[0].stalledSince, 100);
  assertEquals(await f.review(result), new Set());
  assertEquals(f.removed, []);
  // The mtime stays old while size changes: preserved progress must notice it.
  assertEquals(
    await f.review({ ...result, file: { ...result.file, size: 11 } }),
    new Set(["ses_owner"]),
  );
  assertEquals(f.owner.items("ses_owner")[0].stalledSince, undefined);
  assertEquals(
    await f.review({ ...result, file: { ...result.file, size: 11 } }, {
      now: 1_700_000,
    }),
    new Set(["ses_owner"]),
  );
  assertEquals(f.owner.items("ses_owner")[0].stalledSince, 1_000_000);
  assertEquals(
    await f.review(undefined, { now: 1_700_001, sessionRunning: true }),
    new Set(["ses_owner"]),
  );
  assertEquals(f.owner.items("ses_owner")[0].stalledSince, undefined);
  await f.review({ ...result, file: { ...result.file, size: 11 } }, {
    now: 1_700_002,
  });
  assertEquals(
    await f.review({ ...result, file: { ...result.file, size: 11 } }, {
      now: 1_700_001,
      sessionRunning: true,
    }),
    new Set(["ses_owner"]),
  );
  assertEquals(f.owner.items("ses_owner")[0].stalledSince, undefined);
});

Deno.test("shell progress clears on retirement, removal and clear, clamps future mtime and fails open on unreadable files", async () => {
  for (const remove of ["clear", "retire", "event", "replace"]) {
    const f = reviewFixture();
    const result = { file: { exists: true, size: 1, mtimeMs: 100 } };
    await f.review(result);
    if (remove === "clear") f.owner.clear();
    if (remove === "retire") f.owner.retire("ses_owner");
    if (remove === "event") {
      f.owner.event({ type: "shell.deleted", data: { id: f.row.id } });
    }
    if (remove === "replace") f.owner.replace([]);
    f.owner.replace([f.row]);
    // If old progress leaked, the changed size would incorrectly reset the clock.
    await f.review({ file: { ...result.file, size: 2 } });
    assertEquals(f.owner.items("ses_owner")[0].stalledSince, 100);
  }
  for (const mtimeMs of [undefined, NaN, 2_000_000]) {
    const f = reviewFixture();
    const result = { file: { exists: true, size: 1, mtimeMs } };
    await f.review(result);
    assertEquals(f.owner.items("ses_owner")[0].stalledSince, undefined);
  }
  const f = reviewFixture();
  await f.review({ file: { exists: false } });
  assertEquals(f.owner.items("ses_owner")[0].stalledSince, undefined);
  assertEquals(f.owner.busy("ses_owner"), true);
});
