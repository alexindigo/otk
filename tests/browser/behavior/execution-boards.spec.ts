// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExecutionProfile,
  ProgramsFrame,
  ProjectOrderFrame,
} from "@otk/protocol";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession, wire } from "../fixtures/wire.ts";
import { newSessionInTask } from "../pages/crumbs.ts";
import { promptBox } from "../support/prompt.ts";

test.use({ profile: "messages-private-home" });

test("settings.execution-boards-across-themes", {
  tag: ["@menus", "@sessions", "@composer"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(120_000);
  const themes = ["otk-dark", "otk-light", "otk-light-stone"] as const;
  const paint = async (theme: typeof themes[number]) => {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
  };
  const capture = async (screen: string, theme: string) => {
    if (process.env.OTK_CAPTURE_MH17_BOARDS !== "1") return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: info.outputPath(`${screen}-${theme}.png`) });
  };
  await page.setViewportSize({ width: 1280, height: 800 });
  const git = promisify(execFile);
  const neighbors = ["atmosphera", "otk", "scratch", "dotfiles"] as const;
  const { home } = await state.controller.call<{ home: string }>(
    "writeHomeFiles",
    {
      lease: state.lease.lease,
      files: {
        ".config/opencode/.keep": "Cg==",
        ...Object.fromEntries(
          neighbors.map((name) => [`Projects/${name}/.keep`, "Cg=="]),
        ),
      },
    },
  );
  const siblings = neighbors.map((name) => `${home}/Projects/${name}`);
  for (const directory of siblings) await git("git", ["-C", directory, "init"]);
  for (
    const [label, directory] of [
      ["aerial-lock", state.directory],
      ...neighbors.map((name, n) => [name, siblings[n]!]),
    ]
  ) {
    await git("git", [
      "-C",
      directory!,
      "-c",
      "user.name=OTK Fixture",
      "-c",
      "user.email=fixture@otk.invalid",
      "commit",
      "--allow-empty",
      "-m",
      `Board project ${label}`,
    ]);
  }
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "native",
  });
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "sidecar",
  });
  const { session: older, task } = await state.product("tasks.createSession", {
    directory: state.directory,
    name: "Lock timer",
  });
  const edit = await state.product("project.settings", {
    directory: state.directory,
  });
  await state.product("project.update", {
    projectID: edit.projectID,
    directory: edit.directory,
    patch: { name: "aerial-lock" },
  });
  await state.product("session.rename", {
    sessionID: older.id,
    title: "Timer tests",
  });
  const stream = await wire(page);
  await openSession(state, page, older.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  const latest = (t: string) =>
    stream.received.filter((frame) => frame.t === t).at(-1);
  const projectID = () =>
    (latest("projects.order") as ProjectOrderFrame | undefined)?.projects
      .find(({ directories }) => directories.includes(state.directory))?.id;
  await expect.poll(projectID).toBeTruthy();
  const project = { kind: "project", id: projectID()! } as const;
  const { id } = await state.product("programs.create", { name: "Atmosphera" });
  const program = { kind: "program", id } as const;
  const otk = await state.product("programs.create", { name: "OTK" });
  for (const directory of siblings) {
    await state.product("projects.add", { directory });
  }
  const sidebarProject = (directory: string) =>
    (latest("projects.order") as ProjectOrderFrame | undefined)?.projects
      .find(({ directories }) => directories.includes(directory))?.id;
  await expect.poll(() =>
    siblings.every((directory) => sidebarProject(directory))
  ).toBe(true);
  await state.product("programs.assign", {
    project: sidebarProject(siblings[0]!)!,
    program: id,
  });
  await state.product("programs.assign", {
    project: sidebarProject(siblings[1]!)!,
    program: otk.id,
  });
  await state.product("programs.assign", { project: project.id, program: id });
  await state.product("execution.set", { scope: project, mode: "host" });
  const template = "opencode-debian";
  const desired = { mode: "container", scope: program, template } as const;
  await state.product("execution.set", desired);
  const { session } = await state.product("tasks.createSession", {
    taskID: task.id,
  });
  const shader = await state.product("tasks.createSession", {
    directory: state.directory,
    name: "Shader polish",
  });
  await state.product("session.rename", {
    sessionID: shader.session.id,
    title: "Blur radius on HiDPI",
  });
  await state.product("session.rename", {
    sessionID: session.id,
    title: "Lock timer drift fix",
  });
  const answer =
    "The timer re-arms from the callback time. Use the original deadline so delay does not accumulate.";
  await state.queue([answer]);
  await state.product("session.prompt", {
    sessionID: session.id,
    mode: "normal",
    model: { provider: "fake", model: "scripted" },
    parts: [{
      kind: "text",
      text: "The lock timer drifts by a few seconds per hour. Find out why.",
    }],
  });
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(page.getByText(answer, { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  const other = { kind: "other", id: "other" } as const;
  const frames = () => latest("programs") as ProgramsFrame | undefined;
  await expect.poll(() =>
    frames()?.execution?.find((item) => item.scope.id === project.id)?.setting
      .mode
  ).toBe("host");
  const published = frames()!;
  // This is a board fixture, not the isolated Docker test. The browser receives
  // published policy and runtime facts at the same boundary as a real roster.
  // The server remains Host, which fences the later attempted container create.
  const profiles = [
    {
      key: "atmosphera",
      instance: "atmosphera",
      label: "Atmosphera",
      template,
      templateLabel: "opencode + Claude Code (Debian)",
      scope: program,
      scopes: [program],
      status: "running",
      sessions: 6,
      projectSessions: { [project.id]: 3 },
      controls: true,
    },
    {
      key: "alpine",
      instance: "alpine",
      label: "Atmosphera",
      template: "opencode-alpine",
      templateLabel: "opencode (Alpine)",
      scope: program,
      scopes: [],
      status: "stopped",
      sessions: 2,
      controls: true,
    },
    {
      key: "other",
      label: "Other",
      template,
      templateLabel: "opencode + Claude Code (Debian)",
      scope: other,
      scopes: [other],
      status: "not-started",
      sessions: 0,
      controls: true,
    },
  ] satisfies ExecutionProfile[];
  for (const id of ["atmosphera", "alpine"]) {
    stream.fault({
      t: "harness",
      state: "connected",
      target: {
        id,
        kind: "opencode-v2",
        version: "2.5.1",
        label: id,
        status: "connecting",
        capabilities: [],
        container: { status: "stopped" },
      },
    });
  }
  const programFacts = (waiting = false): ProgramsFrame => ({
    ...published,
    revision: published.revision + (waiting ? 2 : 1),
    profiles: waiting
      ? profiles.map((profile) =>
        profile.key === "atmosphera"
          ? { ...profile, status: "stopped" }
          : profile
      )
      : profiles,
    execution: published.execution?.map((row) => {
      if (row.scope.id === program.id) {
        return {
          ...row,
          setting: { mode: "container", template },
          desired,
          targetProfile: "atmosphera",
        };
      }
      if (row.scope.id === other.id) {
        return {
          ...row,
          setting: { mode: "container", template },
          desired: { mode: "container", scope: other, template },
          targetProfile: "other",
        };
      }
      if (waiting && row.scope.id === project.id) {
        return {
          ...row,
          setting: { mode: "inherit" },
          desired,
          targetProfile: "atmosphera",
          targetKind: "container-default",
          targetOwner: {
            kind: "container-default",
            source: "From program Atmosphera (default)",
          },
        };
      }
      return row;
    }),
  });
  stream.fault({ ...programFacts() });

  await page.locator(".otk-settings-entry").click();
  const programs = page.getByRole("region", { name: "Programs", exact: true });
  const table = programs.getByRole("table", { name: "Programs" });
  const names = table.getByRole("rowheader");
  await expect(names).toHaveText([
    "Atmosphera",
    "Atmosphera: opencode (Alpine)",
    "aerial-lock",
    "OTK",
    "Other",
  ]);
  await expect(table.getByText("Existing sessions only", { exact: true }))
    .toHaveCount(1);
  await expect(table.getByText("Set in the project", { exact: true }))
    .toHaveCount(1);
  await programs.evaluate((region) =>
    region.scrollIntoView({ block: "start" })
  );
  for (const theme of themes) {
    await paint(theme);
    await expect(
      table.getByRole("columnheader", { name: "Container", exact: true }),
    ).toBeVisible();
    await expect(table.getByText("Stopped", { exact: true })).toBeVisible();
    await capture("programs", theme);
  }
  await page.getByRole("button", { name: "Close settings", exact: true })
    .click();
  // The approved 1280px board is the native form without a startup-script
  // capability. Limit only the fixture publication, not the real dialog.
  stream.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "project.settings"
  );
  await page.locator(".otk-project-chip-trigger").click();
  await page.getByRole("menuitem", { name: "Edit project", exact: true })
    .click();
  const editReply = () =>
    stream.held.find(({ request }) => request?.method === "project.settings")
      ?.frame;
  await expect.poll(editReply).toBeDefined();
  const result = editReply()!;
  expect(result.outcome).toMatchObject({ ok: true });
  const outcome = result.outcome as { ok: true; result: typeof edit };
  stream.hold(() => false);
  stream.fault({
    ...result,
    outcome: {
      ...outcome,
      result: {
        ...outcome.result,
        fields: outcome.result.fields.filter((field) =>
          field !== "startScript"
        ),
      },
    },
  });
  const dialog = page.getByRole("dialog", {
    name: "Project settings: aerial-lock",
  });
  const execution = dialog.getByRole("region", {
    name: "Execution",
    exact: true,
  });
  await expect(
    dialog.getByRole("textbox", { name: "Project name", exact: true }),
  ).toHaveValue("aerial-lock");
  await expect(
    dialog.getByRole("switch", {
      name: "Auto-accept permissions",
      exact: true,
    }),
  ).not.toBeChecked();
  await expect(execution.getByRole("rowheader")).toHaveText([
    "This project",
    "Program Atmosphera",
  ]);
  await expect.poll(() =>
    execution.getByRole("rowheader", {
      name: "Program Atmosphera",
      exact: true,
    })
      .evaluate((label) => label.scrollWidth - label.clientWidth)
  ).toBeLessThanOrEqual(0);
  for (const theme of themes) {
    await paint(theme);
    await expect(
      execution.getByText("Overridden by this project", { exact: true }),
    ).toBeVisible();
    await expect(
      execution.getByRole("button", { name: "Save execution", exact: true }),
    ).toBeDisabled();
    await expect(
      execution.getByText("Command unavailable in the current context", {
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(execution.getByText("Saved", { exact: true })).toBeVisible();
    await capture("execution", theme);
  }
  await dialog.getByRole("button", { name: /^Close / }).click();

  await page.getByRole("button", { name: "Open right panel", exact: true })
    .click();
  const owner = page.locator(".otk-prompt [data-owner-kind=host-custom]");
  const row = page.locator(
    `[data-session=${
      JSON.stringify(session.id)
    }] [data-owner-kind=host-custom]`,
  );
  await expect(row).toBeVisible();
  await expect(
    page.locator(".otk-prompt").getByRole("button", {
      name: /^Model: .*scripted\b/,
    }),
  )
    .toBeVisible();
  for (const theme of themes) {
    await paint(theme);
    await page.mouse.move(2, 2);
    await page.keyboard.press("Tab");
    const frame = page.locator(".otk-composer");
    const border = () =>
      frame.evaluate((node) => getComputedStyle(node).borderTopColor);
    const before = await border();
    await owner.focus();
    const help = page.getByRole("tooltip");
    await expect(help).toContainText("This machine");
    await expect(help).toContainText("Set in this project");
    await expect(help).toContainText("2 sessions");
    await expect(help).toContainText("program Atmosphera runs in a container");
    await expect.poll(border).toBe(before);
    await capture("owner", theme);
    await page.keyboard.press("Escape");
    await expect(help).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Collapse right panel", exact: true })
    .click();
  await state.product("tasks.rename", { id: task.id, name: "Release 0.12" });
  await state.product("session.rename", {
    sessionID: older.id,
    title: "Draft the release notes",
  });
  await state.product("session.rename", {
    sessionID: session.id,
    title: "Changelog pass",
  });
  await expect(page.getByRole("tab", { name: "Release 0.12" })).toBeVisible();

  // Drive a real fenced request from the staged desired target. The real
  // server still has the explicit Host policy and must reject it.
  stream.fault({ ...programFacts(true) });
  stream.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "tasks.createSession"
  );
  await newSessionInTask(page).click();
  await promptBox(page).fill("Start board container");
  await promptBox(page).press("Enter");
  const pane = page.getByRole("region", { name: "New session", exact: true });
  const waitingReply = () =>
    stream.held.find(({ request }) => request?.method === "tasks.createSession")
      ?.frame;
  await expect.poll(waitingReply).toBeDefined();
  const failure = waitingReply()!;
  expect(failure.outcome).toMatchObject({ ok: false });
  const rejected = failure.outcome as { ok: false; error: { facts?: object } };
  stream.hold(() => false);
  stream.fault({
    ...failure,
    outcome: {
      ...rejected,
      error: {
        ...rejected.error,
        facts: { ...rejected.error.facts, reason: "Image pull failed." },
      },
    },
  });
  await expect(
    pane.getByText(
      "Couldn't start Atmosphera: opencode + Claude Code (Debian)",
      { exact: true },
    ),
  ).toBeVisible();
  const toast = page.locator(".otk-toast");
  await expect(toast.getByRole("button", { name: "New session", exact: true }))
    .toBeVisible();
  await expect.poll(() =>
    stream.sent.find(({ frame }) => frame.method === "tasks.createSession")
      ?.frame.params
  ).toMatchObject({ taskID: task.id, waitFor: desired });
  for (const theme of themes) {
    await paint(theme);
    await expect(pane.getByRole("button", { name: "Retry", exact: true }))
      .toBeVisible();
    await expect(pane.getByRole("button", { name: "Send", exact: true }))
      .toBeDisabled();
    await expect(toast.getByRole("button", { name: "Details", exact: true }))
      .toBeVisible();
    await capture("waiting", theme);
  }
  const records = await state.product("tasks.list", {
    directory: state.directory,
  });
  expect(records.find(({ id }) => id === task.id)?.sessions).toEqual([
    older.id,
    session.id,
  ]);
});
