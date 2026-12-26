// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  diffNightlyFailures,
  formatNightlyIssue,
  type NightlyReportInput,
  runNightlyReport,
} from "./nightly-report.ts";

function fixture(): NightlyReportInput {
  return {
    date: "2026-12-25",
    commit: "123456789abcdef",
    current: ["known", "new-z", "new-a", "known"],
    previous: ["known", "fixed"],
    visual: "failure",
  };
}

Deno.test("nightly failure diff sorts, deduplicates and never mutates inputs", () => {
  const current = Object.freeze(["z", "b", "a", "z", "b"]);
  const previous = Object.freeze(["y", "b", "x", "y"]);
  assertEquals(diffNightlyFailures(current, previous), {
    newlyFailing: ["a", "z"],
    newlyPassing: ["x", "y"],
    stillFailing: ["b"],
  });
  assertEquals(current, ["z", "b", "a", "z", "b"]);
  assertEquals(previous, ["y", "b", "x", "y"]);
});

Deno.test("nightly empty baselines and no failures", () => {
  assertEquals(diffNightlyFailures(["b", "a"], []), {
    newlyFailing: ["a", "b"],
    newlyPassing: [],
    stillFailing: [],
  });
  assertEquals(diffNightlyFailures([], ["b", "a"]), {
    newlyFailing: [],
    newlyPassing: ["a", "b"],
    stillFailing: [],
  });
  assertEquals(diffNightlyFailures([], []), {
    newlyFailing: [],
    newlyPassing: [],
    stillFailing: [],
  });
});

Deno.test("nightly issue reports new failures, recoveries, visual and summary", () => {
  const report = formatNightlyIssue({
    ...fixture(),
    runUrl: "https://github.com/owner/repo/actions/runs/123",
  });
  assertStringIncludes(report, "2026-12-25 | Commit: 123456789");
  assertStringIncludes(report, "Total failing: 3 | Newly failing: 2");
  assertStringIncludes(report, "Newly passing: 1 | Visual: failure");
  assertStringIncludes(report, "| 1 | new-a |\n| 2 | new-z |");
  assertStringIncludes(report, "| 1 | fixed |");
  assertStringIncludes(
    report,
    "Already known / still failing: 1. New failures: 2.",
  );
  assertStringIncludes(
    report,
    "https://github.com/owner/repo/actions/runs/123",
  );
});

Deno.test("nightly issue keeps hundreds of known failures out of new tables", () => {
  const known = Array.from({ length: 475 }, (_, i) => `known-failure-${i}`);
  const report = formatNightlyIssue({
    ...fixture(),
    current: [...known, "new"],
    previous: known,
  });
  assertStringIncludes(report, "Already known / still failing: 475.");
  assertStringIncludes(report, "Newly failing: 1");
  assert(!report.includes("known-failure-"));
  assertStringIncludes(report, "## Newly passing tests\n\n| # | Test |");
  assertStringIncludes(report, "| 1 | None |");
});

Deno.test("nightly issue distinguishes absent and empty baselines and commit lists", () => {
  const absent = formatNightlyIssue({ ...fixture(), previous: undefined });
  assertStringIncludes(absent, "No previous failure baseline");
  assertStringIncludes(absent, "Baseline commit unknown.");
  const empty = formatNightlyIssue({
    ...fixture(),
    current: [],
    previous: [],
    commits: [],
    visual: "success",
  });
  assert(!empty.includes("No previous failure baseline"));
  assert(!empty.includes("Baseline commit unknown"));
  assertStringIncludes(empty, "| # | Commit |\n|---|---|\n| 1 | None |");
  assertStringIncludes(empty, "Visual: success");
});

Deno.test("nightly issue enumerates commits and coverage errors as ASCII Markdown", () => {
  const report = formatNightlyIssue({
    ...fixture(),
    commits: ["abcd123 first change", "bcde234 second | change"],
    errors: ["Missing job\nreceipt", "Missing job\nreceipt", "Error `x`"],
    visual: "cancelled",
    date: "day\u2014date",
  });
  assertStringIncludes(report, "| 1 | abcd123 first change |");
  assertStringIncludes(report, "| 2 | bcde234 second &#124; change |");
  assertStringIncludes(report, "| 1 | Error &#96;x&#96; |");
  assertStringIncludes(report, "| 2 | Missing job receipt |");
  assertStringIncludes(report, "comparisons may be incomplete.");
  assertStringIncludes(report, "Visual: cancelled");
  assert([...report].every((char) => char.charCodeAt(0) <= 127));
});

Deno.test("nightly CLI writes the report using current and previous artifacts", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      root + "/current.json",
      JSON.stringify({
        schema: 1,
        ids: fixture().current,
        errors: ["Failed job: visual"],
      }),
    );
    await Deno.writeTextFile(
      root + "/previous.json",
      JSON.stringify({
        schema: 1,
        commit: "old",
        ids: fixture().previous,
        errors: ["Missing job: browser-2.5.1-1of4"],
      }),
    );
    await Deno.writeTextFile(
      root + "/commits.txt",
      "a123 change\r\nb456 next\n",
    );
    const args = [
      "--current",
      root + "/current.json",
      "--previous",
      root + "/previous.json",
      "--commit",
      fixture().commit,
      "--commits",
      root + "/commits.txt",
      "--visual",
      "failure",
      "--run-url",
      "https://example.test/run/1",
      "--output",
      root + "/issue.md",
    ];
    await runNightlyReport(args, fixture().date);
    const withPreviousErrors = await Deno.readTextFile(root + "/issue.md");
    assertStringIncludes(
      withPreviousErrors,
      "Previous failure baseline had 1 coverage or job error(s); comparisons may be incomplete.",
    );
    assertEquals(
      withPreviousErrors,
      formatNightlyIssue({
        ...fixture(),
        previousErrors: ["Missing job: browser-2.5.1-1of4"],
        commits: ["a123 change", "b456 next"],
        errors: ["Failed job: visual"],
        runUrl: "https://example.test/run/1",
      }),
    );
    await Deno.writeTextFile(root + "/current.json", '["only-failure"]');
    await runNightlyReport([
      "--current",
      root + "/current.json",
      "--commit",
      "short",
      "--visual",
      "skipped",
      "--output",
      root + "/issue.md",
    ]);
    const report = await Deno.readTextFile(root + "/issue.md");
    assertStringIncludes(report, "| 1 | only-failure |");
    assertStringIncludes(report, "No previous failure baseline");
    assertStringIncludes(report, "Visual: skipped");
    await Deno.writeTextFile(root + "/current.json", '{"ids":[42]}');
    await assertRejects(
      () => runNightlyReport(args),
      Error,
      "Invalid failure record",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("nightly CLI rejects missing, duplicate and unknown flags", async () => {
  for (
    const args of [
      [],
      ["--current"],
      ["--unknown", "value"],
      ["--visual", "success", "--visual", "failure"],
      ["--current", "--output"],
    ]
  ) await assertRejects(() => runNightlyReport(args));
});
