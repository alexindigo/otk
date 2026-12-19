// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExecutionProfile,
  ExecutionScope,
  HarnessInstance,
  ProgramsFrame,
  ProjectOrderFrame,
  ServerFrame,
} from "@otk/protocol";
import type { Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import type { TestState } from "../fixtures/test-state.ts";
import { type Frame, openSession, wire } from "../fixtures/wire.ts";

// Reuse the isolated profile's dedicated sidecar HOME rather than changing
// the stock native fixtures or depending on directories in the runner's HOME.
test.use({ profile: "messages-private-home" });

const nativeUnavailable =
  "Native project settings are available once this project's container is running";
const exec = promisify(execFile);

async function seedGitProject(directory: string) {
  // A root commit gives both natives a checkout identity distinct from global.
  await exec("git", [
    "-C",
    directory,
    "-c",
    "user.name=OTK Fixture",
    "-c",
    "user.email=fixture@otk.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "Project paths fixture",
  ], { timeout: 10_000 });
}

async function fixturePodman(state: TestState, home: string) {
  const { root, statePath, version } = state.controller.info!;
  if (!statePath || dirname(home) !== root || dirname(statePath) !== root) {
    throw new Error("Missing isolated sidecar storage paths");
  }
  // SidecarTest uses the private HOME returned by writeHomeFiles. V2 exports
  // root/data through discoveryEnv; V1 exports nothing. Neither exports its
  // native config path, so Podman's XDG config defaults to the private HOME.
  const data = version.startsWith("2.")
    ? join(root, "data")
    : join(home, ".local/share");
  const podman = async (...args: string[]) =>
    (await exec("podman", ["--remote=false", ...args], {
      env: {
        HOME: home,
        XDG_DATA_HOME: data,
        XDG_CONFIG_HOME: join(home, ".config"),
        TMPDIR: join(root, "tmp"),
        PATH: process.env.PATH,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      },
      timeout: 20_000,
    })).stdout.trim();
  const graphRoot = await podman("info", "--format", "{{.Store.GraphRoot}}");
  expect(graphRoot).toBe(join(data, "containers/storage"));
  expect(await realpath(graphRoot)).toBe(graphRoot);
  const install = createHash("sha256").update(resolve(statePath)).digest("hex");
  return { podman, data, install };
}
const projectDialog = (page: Page) =>
  page.getByRole("dialog", { name: /^Project settings:/ });
const projectName = (page: Page) =>
  projectDialog(page).getByRole("textbox", {
    name: "Project name",
    exact: true,
  });
const projectSettingsButton = (page: Page) =>
  page.getByRole("table", { name: "Programs", exact: true }).getByRole(
    "button",
    { name: "Project settings", exact: true },
  );

async function expectWaitingProject(page: Page) {
  const dialog = projectDialog(page);
  const execution = dialog.getByRole("region", {
    name: "Execution",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(execution).toBeVisible();
  await expect(execution.getByRole("button", {
    name: /^New sessions run on: Container:/,
  })).toBeEnabled();
  await expect(execution.getByRole("button", { name: "Paths", exact: true }))
    .toBeEnabled();
  await expect(dialog.getByText(nativeUnavailable, { exact: true }))
    .toBeVisible();
  await expect(projectName(page)).toHaveCount(0);
  await expect(page.locator(".otk-toast")).toHaveCount(0);
  return execution;
}

function startRequests(stream: Awaited<ReturnType<typeof wire>>) {
  return stream.sent.filter(({ frame }) =>
    frame.method === "programs.container.start"
  ).map(({ frame }) => frame.params);
}

function projectIDFor(
  stream: Awaited<ReturnType<typeof wire>>,
  directory: string,
) {
  const frame = stream.received.filter(({ t }) => t === "projects.order").at(
    -1,
  ) as ProjectOrderFrame | undefined;
  return frame?.projects.find((entry) => entry.directories.includes(directory))
    ?.id;
}

test("settings.program-account-identity", { tag: ["@menus"] }, async ({
  isolatedState,
  page,
}) => {
  const hostScope = { kind: "program", id: "host-work" } as const;
  const workScope = { kind: "program", id: "container-work" } as const;
  const otherScope = { kind: "other", id: "other" } as const;
  const stoppedScope = { kind: "program", id: "stopped-work" } as const;
  const projectScope = { kind: "project", id: "override" } as const;
  const container = { mode: "container", template: "debian" } as const;
  const host = { mode: "host" } as const;
  function profile(
    place: string,
    label: string,
    scope: ExecutionScope,
    status: ExecutionProfile["status"],
    retained = false,
  ): ExecutionProfile {
    return {
      key: place,
      instance: place,
      label,
      scope,
      scopes: retained ? [] : [scope],
      template: "debian",
      templateLabel: "Debian",
      status,
      sessions: retained ? 1 : 0,
      controls: false,
    };
  }
  const profiles = [
    profile("running", "Container work", workScope, "running"),
    profile("retained", "Previous container", workScope, "running", true),
    profile("stopped", "Stopped work", stoppedScope, "stopped"),
  ];
  const instances = ["host", "running", "retained", "stopped"].map((
    place,
  ): HarnessInstance => ({
    id: place === "host" ? "host" : `${place}-adapter`,
    place,
    label: place,
    kind: "external",
    version: "fixture",
    status: "connected",
    capabilities: ["providers", "externalTools"],
  }));
  const pending = new Map<string, () => void>();
  const requests: { method: string; target: string; directory: unknown }[] = [];
  await page.routeWebSocket("**/api/ws", (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const frame = JSON.parse(message.toString()) as ServerFrame;
      if (frame.t === "welcome") {
        socket.send(JSON.stringify({
          ...frame,
          roster: { default: "host", instances },
        }));
      } else if (frame.t === "programs") {
        socket.send(JSON.stringify({
          ...frame,
          programs: [
            {
              id: hostScope.id,
              name: "Host work",
              named: true,
              origin: "user",
            },
            {
              id: workScope.id,
              name: "Container work",
              named: true,
              origin: "user",
            },
            {
              id: stoppedScope.id,
              name: "Stopped work",
              named: true,
              origin: "user",
            },
          ],
          execution: [
            { scope: hostScope, setting: host, desired: host },
            { scope: otherScope, setting: host, desired: host },
            {
              scope: workScope,
              setting: container,
              desired: { ...container, scope: workScope },
              targetProfile: "running",
            },
            {
              scope: stoppedScope,
              setting: container,
              desired: { ...container, scope: stoppedScope },
              targetProfile: "stopped",
            },
            {
              scope: projectScope,
              setting: host,
              desired: host,
              label: "Project override",
              parentScope: workScope,
            },
          ],
          profiles,
        }));
      } else if (frame.t !== "harness") socket.send(message);
    });
    socket.onMessage((message) => {
      const frame = JSON.parse(message.toString()) as Frame;
      if (frame.t !== "request" || !frame.method?.startsWith("providers.")) {
        server.send(message);
        return;
      }
      const target = String(frame.params?.instance ?? "host");
      requests.push({
        method: frame.method,
        target,
        directory: frame.params?.directory,
      });
      const respond = (result: unknown) =>
        socket.send(JSON.stringify({
          t: "request.result",
          ref: frame.ref,
          seq: 1,
          outcome: { ok: true, result },
        }));
      if (frame.method === "providers.watch") respond(null);
      if (frame.method === "providers.tools") respond([]);
      if (frame.method === "providers.list") {
        pending.set(target, () =>
          respond([{
            id: "fixture",
            name: "Example provider",
            methods: [],
            connections: [{
              kind: "credential",
              method: "oauth",
              id: "account",
              label: "Example provider",
              needsAuth: false,
              account: { email: `${target}@example.test` },
            }],
          }]));
      }
    });
  });
  await page.goto(isolatedState.url);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const programs = page.getByRole("table", { name: "Programs", exact: true });
  const row = (name: string) =>
    programs.getByRole("row").filter({
      has: page.getByRole("rowheader", { name, exact: true }),
    });
  await expect(
    row("Host work").getByText("Loading accounts...", { exact: true }),
  ).toBeVisible();
  await expect.poll(() => [...pending.keys()].sort()).toEqual([
    "host",
    "retained-adapter",
    "running-adapter",
  ]);
  for (const respond of pending.values()) respond();
  for (
    const [name, target] of [
      ["Host work", "host"],
      ["Other", "host"],
      ["Project override", "host"],
      ["Container work", "running-adapter"],
      ["Previous container: Debian", "retained-adapter"],
    ]
  ) {
    await expect(
      row(name).getByText(`${target}@example.test`, { exact: false }),
    ).toBeVisible();
  }
  await expect(row("Stopped work").getByText("@example.test", { exact: false }))
    .toHaveCount(0);
  for (const target of ["host", "running-adapter", "retained-adapter"]) {
    expect(
      requests.filter((request) => request.target === target).map((
        { method },
      ) => method).sort(),
    )
      .toEqual(["providers.list", "providers.tools", "providers.watch"]);
  }
  expect(requests.every((request) => request.directory === undefined)).toBe(
    true,
  );
  expect(requests.some((request) => request.target === "stopped-adapter")).toBe(
    false,
  );
});

test(
  "settings.container-paths",
  { tag: ["@menus"] },
  async ({ isolatedState: state, page }, info) => {
    const template = "path-fixture";
    const templateFile = `.config/otk/templates/${template}.toml`;
    const captureSettings = process.env.OTK_CAPTURE_CONTAINER_SETTINGS === "1";
    const content =
      `name = "${template}"\nlabel = "Path fixture"\nimage = "debian:stable"\nnetwork = "host"\nmounts = ["~/Projects", "~/Sources"]\nshared = ["~/.config/opencode"]\nreadonly = ["~/Reference.md"]\n[opencode]\nversion = "2.2.6"\nurl = "https://example.test/opencode"\nsha256 = "${
        "a".repeat(64)
      }"\n`;
    const write = (files: Record<string, string>) =>
      state.controller.call("writeHomeFiles", {
        lease: state.lease.lease,
        files,
      });
    const base64 = (value: string) => Buffer.from(value).toString("base64");
    await write({
      "Projects/.keep": "Cg==",
      "Sources/.keep": "Cg==",
      "Builds/.keep": "Cg==",
      "Instance/.keep": "Cg==",
      "Reference.md": base64("# Build reference\n"),
      ".config/opencode/.keep": "Cg==",
      [templateFile]: base64(content),
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await state.product("projects.add", { directory: state.directory });
    const { session } = await state.product("tasks.createSession", {
      directory: state.directory,
      name: "Path settings fixture",
    });
    const { id } = await state.product("programs.create", {
      name: "Workspace",
    });
    await state.product("execution.set", {
      scope: { kind: "program", id },
      mode: "container",
      template,
    });
    const stream = await wire(page);
    await openSession(state, page, session.id);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const templates = page.getByRole("region", {
      name: "Templates",
      exact: true,
    });
    const card = templates.locator("article").filter({
      hasText: "Path fixture",
    });
    const pathStatus = card.getByRole("status", { name: "Path save status" });
    const add = async (where: typeof card, path: string) => {
      await where.getByRole("textbox", { name: "Path", exact: true }).fill(
        path,
      );
      await where.getByRole("button", { name: "Add", exact: true }).click();
    };
    const remove = (where: typeof card, path: string) =>
      where.getByRole("listitem").filter({ hasText: path }).getByRole(
        "button",
        { name: "Remove", exact: true },
      ).click();
    const restore = (where: typeof card, path: string) =>
      where.getByRole("listitem").filter({ hasText: path }).getByRole(
        "button",
        { name: "Restore", exact: true },
      ).click();
    await add(card, "~/Missing");
    await expect(pathStatus).toContainText("does not exist");
    await add(card, "~/invalid:path");
    await expect(pathStatus).toContainText("without colons");
    await write({ [templateFile]: base64(content + "# external edit\n") });
    await add(card, "~/Builds");
    await expect(pathStatus).toContainText("changed on disk");
    await expect(
      page.getByRole("alert", { name: /Saving template paths failed/ }),
    ).toHaveCount(0);
    await add(card, "~/Builds");
    await expect(card.getByText("~/Builds", { exact: true })).toBeVisible();
    await remove(card, "~/Builds");
    await expect(card.getByText("~/Builds", { exact: true })).toHaveCount(0);
    const program = page.getByRole("table", { name: "Programs" }).getByRole(
      "row",
    ).filter({ hasText: "Workspace" });
    await program.getByRole("button", { name: "Paths", exact: true }).click();
    await add(program, "~/Instance");
    await expect(program.getByText("added here", { exact: true }))
      .toBeVisible();
    await remove(program, "~/Instance");
    await expect(program.getByText("~/Instance", { exact: true })).toHaveCount(
      0,
    );
    await remove(program, "~/Sources");
    await expect(program.getByText("removed here", { exact: true }))
      .toBeVisible();
    await restore(program, "~/Sources");
    await expect(program.getByText("removed here", { exact: true }))
      .toHaveCount(0);
    await add(program, "~/Instance");
    await remove(program, "~/Sources");
    await expect(program.getByText("removed here", { exact: true }))
      .toBeVisible();

    async function capture(name: string, where: typeof card) {
      if (!captureSettings) return;
      for (
        const [label, path] of [
          ["Shared (read-write)", "~/.config/opencode"],
          ["Read-only", "~/Reference.md"],
        ]
      ) {
        await expect(
          where.getByRole("region", { name: label, exact: true })
            .getByText(path, { exact: true }),
        ).toBeVisible();
      }
      const input = where.getByRole("textbox", { name: "Path", exact: true });
      await expect(where.getByText("~/Builds", { exact: true })).toHaveCount(0);
      await input.fill("~/Builds");
      await expect(where.getByRole("button", { name: "Add", exact: true }))
        .toBeEnabled();
      await input.blur();
      await page.mouse.move(0, 0);
      try {
        for (
          const [theme, id] of [["dark", "otk-dark"], ["linen", "otk-light"]]
        ) {
          await state.product("prefs.set", { key: "theme", value: id });
          await expect(page.locator("html")).toHaveAttribute(
            "data-otk-theme",
            id,
          );
          await page.evaluate(() => document.fonts.ready);
          await where.evaluate((node) =>
            node.scrollIntoView({ block: "center" })
          );
          await page.screenshot({
            fullPage: false,
            caret: "hide",
            path: info.outputPath(`container-paths-${name}-${theme}.png`),
          });
        }
      } finally {
        await input.clear();
      }
    }
    await capture("template", card);
    await capture("program", program);
    const order = stream.received.filter((frame) =>
      frame.t === "projects.order"
    )
      .map((frame) => frame as unknown as ProjectOrderFrame)
      .find((frame) =>
        frame.projects.some((entry) =>
          entry.directories.includes(state.directory)
        )
      );
    expect(order?.t).toBe("projects.order");
    if (order?.t !== "projects.order") {
      throw new Error(
        "Missing project order frame",
      );
    }
    const projectID =
      order.projects.find((entry) =>
        entry.directories.includes(state.directory)
      )!.id;
    await state.product("programs.assign", { project: projectID, program: id });
    await state.product("execution.set", {
      scope: { kind: "project", id: projectID },
      mode: "container",
      template,
    });
    // Neither opening port may wait for a native settings response.
    stream.hold((_frame, request) => request?.method === "project.settings");
    await projectSettingsButton(page).click();
    const fromPrograms = await expectWaitingProject(page);
    const paths = fromPrograms.getByRole("button", {
      name: "Paths",
      exact: true,
    });
    await paths.click();
    await expect(
      fromPrograms.getByRole("textbox", { name: "Path", exact: true }),
    )
      .toBeEnabled();
    await paths.click();
    await projectDialog(page).getByRole("button", { name: /^Close / }).click();
    await expect(projectDialog(page)).toBeHidden();
    expect(startRequests(stream)).toEqual([]);
    await page.getByRole("button", { name: "Close settings", exact: true })
      .click();
    await page.locator(".otk-project-chip-trigger").click();
    await page.getByRole("menuitem", { name: "Edit project", exact: true })
      .click();
    const dialog = projectDialog(page);
    const execution = await expectWaitingProject(page);
    await execution.getByRole("button", { name: "Paths", exact: true }).click();
    await expect(execution.getByRole("textbox", { name: "Path", exact: true }))
      .toBeEnabled();
    await add(execution, "~/Instance");
    await expect(execution.getByText("added here", { exact: true }))
      .toBeVisible();
    await remove(execution, "~/Instance");
    await expect(execution.getByText("~/Instance", { exact: true }))
      .toHaveCount(0);
    await remove(execution, "~/Sources");
    await expect(execution.getByText("removed here", { exact: true }))
      .toBeVisible();
    await capture("project", execution);
    await restore(execution, "~/Sources");
    await expect(execution.getByText("removed here", { exact: true }))
      .toHaveCount(0);
    await expect(dialog.getByText(nativeUnavailable, { exact: true }))
      .toBeVisible();
    await expect(page.locator(".otk-toast")).toHaveCount(0);
    expect(startRequests(stream)).toEqual([]);
    stream.release();

    // Ordinary browser lanes don't require Podman. Replay a materialized
    // profile at the publication boundary; the Docker suite owns the real
    // launch, restart, and bind assertions for these same controls.
    await dialog.getByRole("button", { name: /^Close / }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const apply = program.getByRole("button", {
      name: "Apply template changes (restarts the container)",
      exact: true,
    });
    await expect(apply).toHaveCount(0);
    const published = stream.received.filter((frame) => frame.t === "programs")
      .at(-1) as
        | ProgramsFrame
        | undefined;
    const waiting = published?.profiles?.find((profile) =>
      profile.scope.kind === "program" && profile.scope.id === id
    );
    if (!published || !waiting) {
      throw new Error("Missing published program profile");
    }
    const instance = "p-01234567890123456789";
    const next: ProgramsFrame = {
      ...published,
      revision: published.revision + 1,
      execution: published.execution?.map((row) =>
        row.targetProfile === waiting.key
          ? { ...row, targetProfile: instance }
          : row
      ),
      profiles: published.profiles?.map((row) =>
        row.key === waiting.key
          ? {
            ...row,
            key: instance,
            instance,
            status: "running",
            templateChanged: ["+ mount ~/Instance", "- mount ~/Sources"],
          }
          : row
      ),
    };
    stream.fault({ ...next });
    await expect(
      program.getByText("+ mount ~/Instance, - mount ~/Sources", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(apply).toBeEnabled();
    expect(
      stream.sent.some(({ frame }) =>
        frame.method === "programs.container.applyTemplate"
      ),
    ).toBe(false);
    // The backend has no such fixture instance. This assertion owns the
    // outgoing target only; leave the unchanged refusal outside this scene.
    stream.hold((_frame, request) =>
      request?.method === "programs.container.applyTemplate"
    );
    await apply.click();
    await expect.poll(() =>
      stream.sent.find(({ frame }) =>
        frame.method === "programs.container.applyTemplate"
      )?.frame.params
    ).toEqual({ instance });
  },
);

// Ordinary collection must not register the disposable-only witness as skipped.
const realContainerTest = process.env.OTK_TEST_REAL_CONTAINER_PATHS === "1"
  ? test
  : undefined;
realContainerTest?.(
  "settings.project-paths-real-container",
  { tag: ["@menus"] },
  async ({ isolatedState: state, page, browser }, info) => {
    expect(process.env.OTK_DOCKER_TEST_DISPOSABLE, "Use the disposable guest")
      .toBe("1");
    info.setTimeout(240_000);

    // The Node browser suite does not import product implementation. Match the
    // exact image and OpenCode pins in packages/containers/templates.ts;
    // omit Claude, and bind the actual checkout at its own absolute path.
    const template = "project-path-witness";
    const containerVersion = "2.2.6";
    const image =
      "docker.io/library/buildpack-deps@sha256:43871fe79d288129dd83926d17113fc25c44a1ef5aef1244cea470c2cf7457a7";
    const sha256 =
      "08bb21d6326ce740d91cce7ebe88a6536933f6e1e30353b91a06b01f25da306c";
    const content = [
      `name = "${template}"`,
      'label = "Project path witness"',
      `image = "${image}"`,
      'network = "pasta"',
      `mounts = [${JSON.stringify(state.directory)}]`,
      "shared = []",
      "readonly = []",
      "[opencode]",
      `version = "${containerVersion}"`,
      `url = "https://github.com/anomalyco/opencode/releases/download/v${containerVersion}/opencode-linux-x64.tar.gz"`,
      `sha256 = "${sha256}"`,
    ].join("\n") + "\n";
    const { home } = await state.controller.call<{ home: string }>(
      "writeHomeFiles",
      {
        lease: state.lease.lease,
        files: {
          "Projects/.keep": "Cg==",
          ".config/opencode/.keep": "Cg==",
          "Instance/.keep": "Cg==",
          [`.config/otk/templates/${template}.toml`]: Buffer.from(content)
            .toString("base64"),
        },
      },
    );
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    const hostVersion = state.controller.info!.version;
    const { podman, data, install } = await fixturePodman(state, home);
    const ownedIDs = async (all = true) =>
      (await podman(
        "ps",
        ...(all ? ["--all"] : []),
        "--no-trunc",
        "--format",
        "{{.ID}}",
        "--filter",
        `label=otk.install=${install}`,
      )).split(/\s+/).filter(Boolean);
    expect(await ownedIDs()).toEqual([]);
    expect(await podman("images", "-aq")).toBe("");
    await seedGitProject(state.directory);
    const { sessionID } = await state.product("projects.add", {
      directory: state.directory,
    });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    const observed = await wire(page);
    await openSession(state, page, sessionID);
    await expect.poll(() => projectIDFor(observed, state.directory))
      .toBeTruthy();
    const id = projectIDFor(observed, state.directory)!;
    const scope = { kind: "project", id } as const;
    await state.product("execution.set", {
      scope,
      mode: "container",
      template,
    });
    const latestPrograms = () =>
      observed.received.filter(({ t }) => t === "programs").at(-1) as
        | ProgramsFrame
        | undefined;
    const profile = () => {
      const frame = latestPrograms();
      const key = frame?.execution?.find((row) =>
        row.scope.kind === "project" && row.scope.id === id
      )?.targetProfile;
      return frame?.profiles?.find((row) => row.key === key);
    };
    function rosterMember(instance: string) {
      let member: HarnessInstance | undefined;
      for (const frame of observed.received as unknown as ServerFrame[]) {
        if (frame.t === "welcome") {
          member = frame.roster?.instances.find(({ id }) => id === instance);
        } else if (frame.t === "harness" && frame.target?.id === instance) {
          member = frame.target;
        }
      }
      return member;
    }
    observed.hold((_frame, request) => request?.method === "project.settings");
    await expect.poll(profile).toMatchObject({ scope, status: "not-started" });
    expect(observed.received.find(({ t }) => t === "welcome")).toMatchObject({
      sidecar: { harness: { version: hostVersion } },
    });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await projectSettingsButton(page).click();
    const execution = await expectWaitingProject(page);
    const opened = await projectDialog(page).elementHandle();
    await execution.getByRole("button", { name: "Paths", exact: true }).click();
    await execution.getByRole("textbox", { name: "Path", exact: true }).fill(
      "~/Instance",
    );
    await execution.getByRole("button", { name: "Add", exact: true }).click();
    await expect(execution.getByText("added here", { exact: true }))
      .toBeVisible();
    await expect(page.locator(".otk-toast")).toHaveCount(0);

    // The Start action for a project profile is in Programs. Use a second
    // browser context, leaving the original dialog mounted and untouched.
    const controls = await (await state.newContext(browser)).newPage();
    const controlWire = await wire(controls);
    await controls.goto(state.url);
    await controls.locator(".otk-settings-entry").click();
    const projectRow = controls.getByRole("table", {
      name: "Programs",
      exact: true,
    }).getByRole("row").filter({
      has: controls.getByRole("button", {
        name: "Project settings",
        exact: true,
      }),
    });
    const start = projectRow.getByRole("button", {
      name: "Start",
      exact: true,
    });
    const stop = projectRow.getByRole("button", { name: "Stop", exact: true });
    await expect(start).toBeEnabled();
    expect(startRequests(observed)).toEqual([]);
    expect(startRequests(controlWire)).toEqual([]);
    expect(profile()).toMatchObject({ scope, template, status: "not-started" });
    expect(profile()?.instance).toBeUndefined();
    expect(await ownedIDs()).toEqual([]);
    let stopped = false;
    try {
      await start.click();
      await expect.poll(() => startRequests(controlWire)).toEqual([{ scope }]);
      await expect.poll(profile, { timeout: 120_000 }).toMatchObject({
        scope,
        template,
        instance: expect.stringMatching(/^p-[a-f0-9]{20}$/),
        status: "running",
        effectivePaths: expect.arrayContaining([
          { field: "mounts", path: "~/Instance", source: "instance-add" },
        ]),
      });
      const instance = profile()!.instance!;
      await expect.poll(() => rosterMember(instance)).toMatchObject({
        id: instance,
        version: containerVersion,
        status: "connected",
        container: { status: "running" },
      });
      await expect(projectRow.getByText("Running", { exact: true }))
        .toBeVisible();
      // Actual rootless-engine evidence, not a replayed Programs/roster frame.
      const ids = await ownedIDs();
      expect(ids).toHaveLength(1);
      const [containerID] = ids;
      const labels = JSON.parse(
        await podman(
          "inspect",
          "--format",
          "{{json .Config.Labels}}",
          containerID,
        ),
      );
      expect(labels).toMatchObject({
        "otk.install": install,
        "otk.instance": instance,
        "otk.data": join(data, "otk/instances", instance),
      });
      expect(
        await podman("inspect", "--format", "{{.State.Running}}", containerID),
      )
        .toBe("true");
      const mounts = JSON.parse(
        await podman("inspect", "--format", "{{json .Mounts}}", containerID),
      );
      expect(mounts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          Type: "bind",
          Source: state.directory,
          Destination: state.directory,
          RW: true,
        }),
        expect.objectContaining({
          Type: "bind",
          Source: join(home, "Instance"),
          Destination: join(home, "Instance"),
          RW: true,
        }),
      ]));
      await expect.poll(() =>
        observed.held.some(({ request }) =>
          request?.method === "project.settings" &&
          request.params?.directory === state.directory
        )
      ).toBe(true);
      await expect(projectName(page)).toHaveCount(0);
      observed.release();
      await expect(projectName(page)).toBeVisible();
      await expect(projectName(page)).toBeEditable();
      await expect(
        projectDialog(page).getByText(nativeUnavailable, { exact: true }),
      )
        .toHaveCount(0);
      expect(await opened!.evaluate((element) => element.isConnected)).toBe(
        true,
      );
      expect(startRequests(observed)).toEqual([]);
      expect(startRequests(controlWire)).toEqual([{ scope }]);
      await info.attach("real-project-container", {
        body: JSON.stringify({
          hostVersion,
          containerID,
          profile: profile(),
          roster: rosterMember(instance),
        }),
        contentType: "application/json",
      });

      await stop.click();
      await expect.poll(profile, { timeout: 30_000 }).toMatchObject({
        instance,
        status: "stopped",
      });
      expect(await ownedIDs(false)).toEqual([]);
      const stoppedIDs = await ownedIDs();
      if (stoppedIDs.length) {
        expect(stoppedIDs).toEqual([containerID]);
        expect(
          await podman(
            "inspect",
            "--format",
            "{{.State.Running}}",
            containerID,
          ),
        ).toBe("false");
      }
      stopped = true;
    } finally {
      if (!stopped && profile()?.instance) {
        await state.product("programs.container.stop", { scope }).catch(
          (error) => info.attach("fixture-stop-error", { body: String(error) }),
        );
      }
      for (const containerID of await ownedIDs()) {
        expect(containerID).toMatch(/^[a-f0-9]{64}$/);
        await podman("rm", "-f", "--ignore", containerID);
      }
      expect(await ownedIDs()).toEqual([]);
      // Let Podman release its sub-UID overlay files before the controller
      // removes the fixture tree. This store was empty before Start.
      await podman("image", "rm", "--ignore", image);
      expect(await podman("images", "-aq")).toBe("");
      await chmod(join(data, "otk/releases", `${containerVersion}-none`), 0o700)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
    }
  },
);

test(
  "settings.execution-program-list",
  { tag: ["@menus"] },
  async ({ isolatedState: state, page }) => {
    await state.controller.call("writeHomeFiles", {
      lease: state.lease.lease,
      files: { "Projects/.keep": "Cg==", ".config/opencode/.keep": "Cg==" },
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    await state.product("programs.create", { name: "Work" });
    const stream = await wire(page);
    await page.goto(state.url);
    await page.locator(".otk-settings-entry").click();
    const programs = page.getByRole("table", { name: "Programs" });
    await expect(programs.getByRole("rowheader")).toHaveText(["Work", "Other"]);
    await expect(
      programs.getByRole("columnheader", { name: "Container", exact: true }),
    ).toHaveCount(0);
    await expect(programs.getByRole("status")).toHaveCount(0);
    const other = programs.getByRole("row").filter({ hasText: "Other" });
    await other.getByRole("button", { name: /New sessions run on: Host/ })
      .click();
    await page.getByText("Container: opencode + Claude Code (Debian)", {
      exact: true,
    }).last().click();
    await expect.poll(() =>
      stream.sent.find(({ frame }) => frame.method === "execution.set")?.frame
        .params
    ).toEqual({
      scope: { kind: "other", id: "other" },
      mode: "container",
      template: "opencode-debian",
    });
    await expect(
      other.getByRole("button", { name: /New sessions run on: Container:/ }),
    ).toBeVisible();
  },
);

test(
  "sessions.settings-other-container",
  { tag: ["@sessions"] },
  async ({ isolatedState: state, page }, info) => {
    await state.controller.call("writeHomeFiles", {
      lease: state.lease.lease,
      files: { "Projects/.keep": "Cg==", ".config/opencode/.keep": "Cg==" },
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    const stream = await wire(page);
    const setting = () =>
      (stream.received.filter((frame) => frame.t === "programs").at(-1) as
        | ProgramsFrame
        | undefined)?.containerSettings?.setting;
    await page.goto(state.url);
    await page.locator(".otk-settings-entry").click();
    const programs = page.getByRole("region", {
      name: "Programs",
      exact: true,
    });
    const templates = page.getByRole("region", {
      name: "Templates",
      exact: true,
    });
    const picker = programs.getByRole("button", {
      name: /^New sessions run on:/,
    });
    await expect(templates).toContainText(
      "OpenCode 2.2.6, Claude Code 2.1.323",
    );
    await expect(templates).toContainText("Network: pasta");
    await expect(templates).toContainText("Mounts:");
    await expect(templates.getByRole("button")).toHaveCount(0);
    await expect(picker).toHaveAccessibleName("New sessions run on: Host");
    await picker.click();
    await page.getByText("Container: opencode + Claude Code (Debian)", {
      exact: true,
    }).last().click();
    await expect.poll(setting).toEqual({
      program: "other",
      container: true,
      template: "opencode-debian",
    });
    await expect(picker).toHaveAccessibleName(/Container: opencode/);
    await expect(programs.getByText(/Changes apply to new sessions/))
      .toBeVisible();
    await expect(programs.getByRole("status")).toHaveCount(0);
    await expect(programs.getByRole("button", { name: "Start", exact: true }))
      .toBeEnabled();
    await picker.click();
    await expect(
      page.getByText("Container: opencode + Claude Code (Debian)", {
        exact: true,
      }).last(),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    if (process.env.OTK_CAPTURE_CONTAINER_SETTINGS === "1") {
      for (
        const [theme, id] of [["dark", "otk-dark"], ["linen", "otk-light"]]
      ) {
        await state.product("prefs.set", { key: "theme", value: id });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          id,
        );
        await page.evaluate(() => document.fonts.ready);
        await programs.evaluate((node) =>
          node.scrollIntoView({ block: "start" })
        );
        await page.screenshot({
          path: info.outputPath(`container-settings-${theme}.png`),
        });
      }
    }

    await state.product("programs.container", {
      program: "other",
      container: true,
      template: "missing-template",
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    await page.reload();
    if (!(await programs.isVisible())) {
      await page.locator(
        ".otk-settings-entry",
      ).click();
    }
    await expect(picker).toHaveAccessibleName(/missing-template/);
    await picker.click();
    await page.getByText("Host", { exact: true }).last().click();
    await expect(picker).toHaveAccessibleName("New sessions run on: Host");
    await expect.poll(() => setting()?.container).toBe(false);
  },
);
