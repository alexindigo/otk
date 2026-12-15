// SPDX-License-Identifier: LGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "isolated" });

test("sessions.project-owner-follows-local-git-evidence-in-open-sidebar", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ page, isolatedState: state }) => {
  const paths = ["owner-added", "no-git", "no-remote", "non-github"]
    .map((name) => join(dirname(state.directory), name));
  const [added, noGit, noRemote, nonGitHub] = paths;
  const discovered = state.directory;
  const git = (path: string, ...args: string[]) =>
    promisify(execFile)("git", ["-C", path, ...args]);
  for (const path of paths) await mkdir(path);
  for (const path of [added, noRemote, nonGitHub]) {
    await git(path, "init", "--quiet");
  }
  await git(
    added,
    "remote",
    "add",
    "origin",
    "https://github.com/alexindigo/already.git",
  );
  await git(
    nonGitHub,
    "remote",
    "add",
    "origin",
    "https://example.invalid/alexindigo/not-github.git",
  );
  await rename(
    join(discovered, ".git"),
    join(discovered, ".initial-fixture-git"),
  );
  await state.product("layout.patch", {
    leftCollapsed: false,
    discoveredCollapsed: false,
  });
  await state.product("programs.auto", { value: true });
  await state.product("projects.templates", { templates: [discovered] });
  await state.native("/session", "POST", {
    title: "Native-only discovered project",
  });
  for (const directory of paths) {
    await state.product("projects.add", { directory });
  }
  await page.goto(state.url);
  const row = (directory: string) =>
    page.locator(`.otk-project-row[data-project=${JSON.stringify(directory)}]`);
  const inGroup = (label: string, directory: string) =>
    page.locator("section.otk-program-group")
      .filter({ has: page.getByText(label, { exact: true }) }).locator(
        row(directory),
      );
  await expect(inGroup("alexindigo", added)).toBeVisible();
  await expect(inGroup("Other", discovered)).toBeVisible();
  expect(
    (await state.product("inbox.get", {})).inbox.projects.some((p) =>
      p.directory === discovered
    ),
  ).toBe(false);
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations++;
  });
  await git(discovered, "init", "--quiet");
  await git(
    discovered,
    "remote",
    "add",
    "origin",
    "git@github.com:alexindigo/watched.git",
  );
  await expect(inGroup("alexindigo", discovered)).toBeVisible();
  await expect(row(discovered)).toHaveCount(1);
  await git(
    discovered,
    "remote",
    "set-url",
    "origin",
    "https://github.com/new-owner/watched.git",
  );
  await expect(inGroup("new-owner", discovered)).toBeVisible();
  await expect(row(discovered)).toHaveCount(1);
  await expect(inGroup("alexindigo", added)).toBeVisible();
  for (const directory of [noGit, noRemote, nonGitHub]) {
    await expect(inGroup("Other", directory)).toBeVisible();
  }
  expect(navigations).toBe(0);
});
