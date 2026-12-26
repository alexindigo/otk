// SPDX-License-Identifier: LGPL-3.0-only
export type NightlyReportInput = {
  date: string;
  commit: string;
  current: readonly string[];
  previous?: readonly string[];
  previousErrors?: readonly string[];
  commits?: readonly string[];
  visual: string;
  runUrl?: string;
  errors?: readonly string[];
};

export function diffNightlyFailures(
  current: readonly string[],
  previous: readonly string[],
): {
  newlyFailing: string[];
  newlyPassing: string[];
  stillFailing: string[];
} {
  const now = new Set(current), before = new Set(previous);
  return {
    newlyFailing: [...now].filter((id) => !before.has(id)).sort(),
    newlyPassing: [...before].filter((id) => !now.has(id)).sort(),
    stillFailing: [...now].filter((id) => before.has(id)).sort(),
  };
}

function markdownText(text: string): string {
  return text.replace(
    /[^\x20-\x7e]/g,
    (char) =>
      /\s/.test(char)
        ? " "
        : "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  ).replace(/[\\`*_{}[\]<>|]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function reportTable(heading: string, rows: readonly string[]): string[] {
  return [
    `| # | ${heading} |`,
    "|---|---|",
    ...rows.map((row, i) => `| ${i + 1} | ${markdownText(row)} |`),
    ...(rows.length ? [] : ["| 1 | None |"]),
  ];
}

export function formatNightlyIssue(input: NightlyReportInput): string {
  const diff = diffNightlyFailures(input.current, input.previous ?? []);
  return [
    "# Nightly test status",
    "",
    `${markdownText(input.date)} | Commit: ${
      markdownText(input.commit.slice(0, 9))
    } | Total failing: ${
      new Set(input.current).size
    } | Newly failing: ${diff.newlyFailing.length} | Newly passing: ${diff.newlyPassing.length} | Visual: ${
      markdownText(input.visual)
    }${input.runUrl ? ` | Run: ${markdownText(input.runUrl)}` : ""}`,
    "",
    "## Newly failing tests",
    "",
    ...reportTable("Test", diff.newlyFailing),
    "",
    "## Newly passing tests",
    "",
    ...reportTable("Test", diff.newlyPassing),
    "",
    `Already known / still failing: ${diff.stillFailing.length}. New failures: ${diff.newlyFailing.length}.`,
    ...(input.previous === undefined
      ? ["No previous failure baseline; current failures are treated as new."]
      : []),
    ...(input.previousErrors?.length
      ? [
        `Previous failure baseline had ${
          new Set(input.previousErrors).size
        } coverage or job error(s); comparisons may be incomplete.`,
      ]
      : []),
    "",
    "## Commits since the previous nightly",
    "",
    ...(input.commits === undefined
      ? ["Baseline commit unknown."]
      : reportTable("Commit", input.commits)),
    "",
    "## Coverage or job errors",
    "",
    ...reportTable("Error", [...new Set(input.errors ?? [])].sort()),
    ...(input.errors?.length
      ? [
        "",
        "Coverage is incomplete or jobs failed; comparisons may be incomplete.",
      ]
      : []),
    "",
  ].join("\n");
}

type FailureRecord = { ids: string[]; errors?: string[] };

function readFailureRecord(text: string): FailureRecord {
  const value = JSON.parse(text);
  const record = Array.isArray(value) ? { ids: value } : value;
  if (
    !record || !Array.isArray(record.ids) ||
    record.ids.some((id: unknown) => typeof id !== "string") ||
    (record.errors !== undefined &&
      (!Array.isArray(record.errors) ||
        record.errors.some((error: unknown) => typeof error !== "string")))
  ) throw new Error("Invalid failure record");
  return record;
}

function reportDate(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${
    String(now.getDate()).padStart(2, "0")
  }`;
}

/** Shared CLI path, callable without granting subprocess permissions to tests. */
export async function runNightlyReport(
  args: readonly string[],
  date = reportDate(),
): Promise<void> {
  const allowed = [
    "--current",
    "--previous",
    "--commit",
    "--commits",
    "--visual",
    "--run-url",
    "--output",
  ];
  if (
    args.length % 2 ||
    args.some((arg, i) =>
      i % 2 === 0 &&
      (!allowed.includes(arg) || args.indexOf(arg) !== i ||
        !args[i + 1] || args[i + 1].startsWith("--"))
    )
  ) throw new Error("Expected unique --flag value pairs");
  const flags = new Map(
    Array.from(
      { length: args.length / 2 },
      (_, i) => [args[2 * i], args[2 * i + 1]],
    ),
  );
  for (const required of ["--current", "--commit", "--visual", "--output"]) {
    if (!flags.has(required)) throw new Error(`Missing ${required}`);
  }
  const current = readFailureRecord(
    await Deno.readTextFile(flags.get("--current")!),
  );
  const previousRecord = flags.has("--previous")
    ? readFailureRecord(await Deno.readTextFile(flags.get("--previous")!))
    : undefined;
  const commits = flags.has("--commits")
    ? (await Deno.readTextFile(flags.get("--commits")!)).split(/\r?\n/)
      .filter((line) => line.trim())
    : undefined;
  await Deno.writeTextFile(
    flags.get("--output")!,
    formatNightlyIssue({
      date,
      commit: flags.get("--commit")!,
      current: current.ids,
      previous: previousRecord?.ids,
      previousErrors: previousRecord?.errors,
      commits,
      visual: flags.get("--visual")!,
      runUrl: flags.get("--run-url"),
      errors: current.errors,
    }),
  );
}

if (import.meta.main) await runNightlyReport(Deno.args);
