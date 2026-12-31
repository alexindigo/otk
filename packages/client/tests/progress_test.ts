// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  createProgress,
  ProgressEstimate,
  scopedProgressDisplay,
} from "../progress.ts";
import type { ProgressFacts } from "@otk/protocol";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";
import { createState } from "../state.ts";
const facts = (completed = 0, activeMs = 0): ProgressFacts => ({
  generation: "one",
  phase: "summaries",
  eligible: 100,
  completed,
  activeMs,
  queued: 100 - completed,
  chunks: completed,
  messages: completed * 10,
  started: 0,
  advanced: 1000,
});
Deno.test("ready progress clears pending copy for every resource label", () => {
  const estimate = new ProgressEstimate();
  estimate.update({ ...facts(), phase: "ready" });
  for (
    const label of ["Loading messages", "Loading sessions", "Indexing sessions"]
  ) {
    assertEquals(estimate.display(label, 1000), { busy: false, text: "" });
  }
});
Deno.test("stalled indexing distinguishes queue admission from native response", () => {
  const estimate = new ProgressEstimate();
  estimate.update({ ...facts(), wait: "waiting for a native read slot" });
  assertEquals(
    estimate.display("Indexing sessions", 61000).text,
    "Indexing sessions: 0 of 100. No progress for 1m, waiting for a native read slot",
  );
  estimate.update({ ...facts(), wait: "waiting for native data" });
  assertStringIncludes(
    estimate.display("Indexing sessions", 61000).text,
    "opencode isn't responding",
  );
});
Deno.test("progress estimates steady work from active time, never from waiting", () => {
  const owner = new ProgressEstimate();
  owner.update(facts());
  owner.update(facts(10, 1000));
  assertEquals(owner.display("Summaries", 1000).rate, 10);
  assertEquals(owner.display("Summaries", 1000).eta, [9, 9]);
  owner.update(facts(10, 1000));
  assertEquals(owner.display("Summaries", 30000).eta, [9, 9]);
  owner.update({ ...facts(10, 1000), wait: "native unavailable" });
  const stalled = owner.display("Summaries", 61000);
  assertEquals(stalled.eta, undefined);
  for (
    const copy of [
      "No progress for 1m",
      "opencode isn't responding",
      "10 of 100",
    ]
  ) assertStringIncludes(stalled.text, copy);
  const page = new ProgressEstimate();
  page.update({
    ...facts(),
    phase: "reading",
    wait: "waiting for the newest page",
  });
  assertEquals(
    page.display("Loading messages", 9000).text,
    "Loading messages...",
  );
  assertEquals(
    page.display("Loading messages", 20000).text,
    "Loading messages... 20s",
  );
  assertEquals(
    page.display("Loading messages", 61000).text,
    "Still loading messages (1m 1s): waiting for opencode to respond",
  );
  assertEquals(
    page.display("Loading sessions", 61000).text,
    "Still loading sessions (1m 1s): waiting for opencode to respond",
  );
});
Deno.test("progress shares human durations for long stalls, page elapsed time and ETA", () => {
  const owner = new ProgressEstimate();
  owner.update(facts());
  assertEquals(
    owner.display("Indexing sessions", 1036863_000).text,
    "Indexing sessions: 0 of 100. No progress for 12d 1m 2s, waiting for more information",
  );
  owner.update({ ...facts(), phase: "reading" });
  assertEquals(
    owner.display("Loading messages", 1036863_000).text,
    "Still loading messages (12d 1m 3s): waiting for more information",
  );
  owner.update({ ...facts(), generation: "eta" });
  owner.update({ ...facts(1, 86400_000), generation: "eta" });
  assertEquals(
    owner.display("Indexing sessions", 1000).text,
    "Indexing sessions: 1 of 100, about 99d left",
  );
});
Deno.test("progress gives bursty rates a range and resets on generation replacement", () => {
  const owner = new ProgressEstimate();
  owner.update(facts());
  owner.update(facts(1, 1000));
  owner.update(facts(21, 2000));
  const range = owner.display("Summaries", 2000).eta!;
  assert(range[1] > range[0]);
  owner.update({ ...facts(21, 2000), generation: "two" });
  assertEquals(owner.display("Summaries", 2000).rate, undefined);
  assertEquals(owner.display("Summaries", 2000).eta, undefined);
  owner.update({ ...facts(22, 3000), generation: "two", eligible: null });
  assertEquals(owner.display("Summaries", 3000).eta, undefined);
  assertEquals(
    owner.display("Indexing sessions", 3000).text,
    "Indexing sessions: 22 found",
  );
});
Deno.test("completed discovery silences ongoing summaries and a new owner restarts finite indexing", () => {
  const owner = new ProgressEstimate();
  owner.update({
    ...facts(12),
    eligible: 13,
    phase: "summaries",
    discovery: "complete",
  });
  assertEquals(owner.display("Indexing sessions", 60000), {
    busy: false,
    text: "",
  });
  owner.update({
    ...facts(1),
    generation: "replacement",
    eligible: null,
    phase: "enumerating",
    discovery: "enumerating",
  });
  assertEquals(
    owner.display("Indexing sessions", 1000).text,
    "Indexing sessions: 1 found",
  );
});

Deno.test("progress snapshots retire scopes when their source owner disappears", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const owner = createProgress();
  try {
    owner.snapshot([{ ...facts(12), directory: "/old", phase: "enumerating" }]);
    assertEquals(owner.has("/old"), true);
    owner.snapshot([{
      ...facts(12),
      phase: "summaries",
      discovery: "complete",
    }]);
    assertEquals(owner.has("/old"), false);
    assertEquals(owner.display("", "Indexing sessions"), {
      busy: false,
      text: "",
    });
    clock.runNext();
    assertEquals(clock.pending, 0);
    owner.snapshot([]);
    clock.runNext();
    assertEquals(owner.has(""), false);
  } finally {
    owner.stop();
  }
});
Deno.test("progress coalesces burst publication and retires its clock when work is ready", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const owner = createProgress();
  let publications = 0;
  const release = owner.subscribe(() => publications++);
  try {
    for (let i = 0; i < 20; i++) owner.receive("scope", facts(i, i * 100));
    assertEquals(publications, 0);
    clock.runNext();
    assertEquals(publications, 1);
    owner.reset("scope");
    owner.receive("scope", { ...facts(20, 2000), phase: "ready" });
    clock.runNext();
    assertEquals(publications, 2);
    assertEquals(owner.display("scope", "Summaries").rate, undefined);
    assertEquals(clock.pending, 0);
  } finally {
    release();
    owner.stop();
  }
});

Deno.test("progress does not publish a tick with the same display", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const owner = createProgress();
  let publications = 0;
  const release = owner.subscribe(() => publications++);
  try {
    owner.receive("scope", facts(0, 0));
    clock.runNext();
    assertEquals(publications, 1);
    clock.runNext();
    assertEquals(publications, 1);
    owner.receive("scope", facts(1, 100));
    clock.runNext();
    assertEquals(publications, 2);
  } finally {
    release();
    owner.stop();
  }
});

Deno.test("scoped progress follows directory evidence and publishes phase changes", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const owner = createProgress();
  const label = "Indexing sessions";
  const silent = { busy: false, text: "" };
  const now = Date.now();
  const display = (directory?: string) =>
    scopedProgressDisplay(owner, directory, label, now);
  const observed: boolean[] = [];
  const release = owner.subscribe(() => observed.push(display("/unseen").busy));
  try {
    const global = { ...facts(12), started: now, advanced: now };
    owner.receive("", { ...global, phase: "enumerating" });
    assertEquals(display("/unseen").text, `${label}: 12 of 100`);
    clock.runNext();
    owner.receive("", global);
    clock.runNext(); // The global copy is unchanged, but the fallback ends.
    assertEquals(observed, [true, false]);
    assertEquals(display("/unseen"), silent);
    assertEquals(display().text, `${label}: 12 of 100`);
    assertEquals(display("").text, `${label}: 12 of 100`);

    owner.receive("/busy", { ...global, completed: 3, eligible: 5 });
    assertEquals(display("/busy").text, `${label}: 3 of 5`);
    owner.receive("/ready", { ...facts(), phase: "ready" });
    assert(owner.has("/ready"));
    assertEquals(owner.phase("/ready"), "ready");
    assertEquals(display("/ready"), silent);

    owner.receive("", { ...global, phase: "enumerating" });
    assertEquals(display("/ready"), silent);
    owner.reset("/ready");
    assertEquals(owner.has("/ready"), false);
    assertEquals(owner.phase("/ready"), undefined);
    assertEquals(display("/ready").text, `${label}: 12 of 100`);
  } finally {
    release();
    owner.stop();
  }
});

Deno.test("progress publishes and dates its display by its environment", () => {
  const environment = manualEnvironment({ now: 1_000 });
  const owner = createProgress(createState, environment);
  let publications = 0;
  const release = owner.subscribe(() => publications++);
  const live = { ...facts(5, 500), started: 1_000, advanced: 1_000 };
  try {
    owner.receive("scope", live);
    assertEquals(environment.clock.pending, 1);
    environment.advance(1_000);
    assertEquals(publications, 1);
    environment.advance(60_000);
    assertEquals(
      owner.display("scope", "Summaries"),
      owner.display("scope", "Summaries", 62_000),
    );
    assert(
      owner.display("scope", "Summaries").text !==
        owner.display("scope", "Summaries", 1_000).text,
      "the display depends on the time it is read",
    );
    owner.stop();
    assertEquals(environment.clock.pending, 0);
  } finally {
    release();
    owner.stop();
  }
});
