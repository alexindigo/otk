// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ProjectOrderFrame,
  SigningFrame,
  SigningPeer,
  SigningSet,
} from "@otk/protocol";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page, TestInfo } from "@playwright/test";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession, wire } from "../fixtures/wire.ts";
import type { TestState } from "../fixtures/test-state.ts";
import { seed } from "../pages/attention.ts";

const local = {
  holderID: "laptop",
  fingerprint: "SHA256:work-key",
  label: "Work commits",
  holderLabel: "Laptop",
  online: true,
  publicKey: "local",
};
const remote = {
  holderID: "server",
  fingerprint: "SHA256:lab-key",
  label: "Lab commits",
  holderLabel: "Lab server",
  online: true,
  publicKey: "remote",
};
const peer: SigningPeer = {
  id: remote.holderID,
  address: "lab.local:4310",
  label: "Lab server",
  lastSeen: 1,
  online: true,
};

function fixtureFrame(program: string, project: string): SigningFrame {
  return {
    t: "signing",
    revision: 1000,
    installation: { id: local.holderID, label: local.holderLabel },
    sources: [{
      id: "agent",
      kind: "agent-socket",
      path: "/fixture/agent.sock",
      label: "SSH_AUTH_SOCK",
      status: "online",
    }],
    keys: [{ ...local, sourceID: "agent", volunteered: false }],
    pool: [],
    peers: [],
    acceptPeers: false,
    policy: [
      { scope: { kind: "default", id: "" }, setting: "inherit" },
      { scope: { kind: "program", id: program }, setting: "inherit" },
      { scope: { kind: "project", id: project }, setting: "inherit" },
    ],
  };
}

/** Fixture owns only signing publications and receipts. Real native metadata,
 * Programs and Project settings continue through the normal product socket. */
async function signingFixture(page: Page, state: TestState) {
  const traffic = await wire(page, function intercept(frame) {
    return frame.method?.startsWith("signing.")
      ? { ...frame, method: "signing.state", params: {} }
      : frame;
  });
  traffic.hold(function hold(frame, request) {
    return frame.t === "request.result" &&
      request?.method?.startsWith("signing.") === true;
  });
  const session = await seed(state, "Signing policy");
  const { id: program } = await state.product("programs.create", {
    name: "Development",
  });
  await openSession(state, page, session.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  function projectID() {
    const frames = traffic.received.filter((frame) =>
      frame.t === "projects.order"
    );
    return (frames.at(-1) as ProjectOrderFrame | undefined)?.projects
      .find(({ directories }) => directories.includes(state.directory))?.id;
  }
  await expect.poll(projectID).toBeTruthy();
  const project = projectID()!;
  await state.product("programs.assign", { project, program });
  const frame = fixtureFrame(program, project);
  function publish() {
    traffic.fault({ ...frame, revision: ++frame.revision });
  }
  async function receipt(method: string, params: unknown, result: unknown) {
    function outstanding() {
      return traffic.held.find(({ request }) => request?.method === method);
    }
    await expect.poll(outstanding).toBeDefined();
    const item = outstanding()!;
    expect(item.request!.params).toEqual(params);
    traffic.held.splice(traffic.held.indexOf(item), 1);
    traffic.fault({ ...item.frame, outcome: { ok: true, result } });
  }
  return { frame, program, project, publish, receipt };
}

async function capture(
  page: Page,
  info: TestInfo,
  state: TestState,
  name: string,
  open?: () => Promise<void>,
) {
  if (process.env.OTK_CAPTURE_SIGNING_SETTINGS !== "1") return;
  for (const [theme, label] of [["otk-dark", "dark"], ["otk-light", "linen"]]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.evaluate(() => document.fonts.ready);
    await open?.();
    await page.screenshot({
      path: info.outputPath(`signing-${name}-${label}.png`),
      animations: "disabled",
      caret: "hide",
    });
    if (open) await page.keyboard.press("Escape");
  }
}

test.use({ profile: "project-settings" });

test("settings.signing-pool-and-policy-publications", {
  tag: ["@menus", "@projects"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1440, height: 980 });
  const { frame, program, project, publish, receipt } = await signingFixture(
    page,
    state,
  );
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const signing = page.getByRole("region", { name: "Signing", exact: true });
  await expect(page.locator(".otk-settings-content > :last-child"))
    .toHaveAccessibleName("Signing");
  await expect(signing.getByRole("heading", { name: "Signing", exact: true }))
    .toBeAttached();
  await expect(signing.getByText(
    "Keys this OTK and connected OTKs share for signing git commits.",
    { exact: true },
  )).toBeVisible();
  publish();
  await receipt("signing.state", {}, frame);
  const localSection = signing.getByRole("region", {
    name: "This OTK",
    exact: true,
  });
  const peers = signing.getByRole("region", {
    name: "Connected OTKs",
    exact: true,
  });
  const pool = signing.getByRole("region", { name: "Key pool", exact: true });
  const volunteer = localSection.getByRole("switch", {
    name: "Volunteer",
    exact: true,
  });
  await volunteer.check();
  await expect(volunteer).toBeChecked();
  await expect(pool.getByText("Work commits", { exact: true })).toHaveCount(0);
  await receipt("signing.volunteer", {
    sourceID: "agent",
    fingerprint: local.fingerprint,
    volunteered: true,
  }, { revision: frame.revision + 1 });
  frame.keys[0].volunteered = true;
  frame.pool = [local];
  publish();
  await expect(pool.getByText("Work commits", { exact: true })).toBeVisible();
  const accept = peers.getByRole("switch", { name: "Accept peer connections" });
  await accept.check();
  await receipt("signing.peers.accept", { accept: true }, {
    revision: frame.revision + 1,
  });
  frame.acceptPeers = true;
  publish();
  await peers.getByRole("textbox", { name: "OTK host:port" }).fill(
    peer.address!,
  );
  await peers.getByRole("button", { name: "Add OTK", exact: true }).click();
  await receipt("signing.peers.add", { address: peer.address }, {
    revision: frame.revision + 1,
  });
  frame.peers = [peer];
  frame.pool.push(remote);
  publish();
  const peerRow = peers.getByRole("group", { name: peer.label });
  await expect(peerRow.getByText("Connected", { exact: true })).toBeVisible();
  await expect(pool.getByRole("group", { name: remote.label })).toContainText(
    peer.label,
  );
  await signing.evaluate((region) => region.scrollIntoView({ block: "start" }));
  await capture(page, info, state, "settings");

  const defaultScope = { kind: "default", id: "" } as const;
  const defaultCard = signing.getByRole("region", { name: "Default key" });
  await expect(defaultCard.getByText("Default key", { exact: true }))
    .toHaveCount(1);
  const defaultPicker = defaultCard.getByRole("button", {
    name: /^Default key:/,
  });
  await defaultPicker.click();
  await page.getByRole("checkbox", { name: "Work commits" }).check();
  const localRef = { holderID: local.holderID, fingerprint: local.fingerprint };
  const remoteRef = {
    holderID: remote.holderID,
    fingerprint: remote.fingerprint,
  };
  await receipt("signing.set", { scope: defaultScope, key: localRef }, {
    revision: frame.revision + 1,
  });
  frame.policy[0] = {
    scope: defaultScope,
    setting: localRef,
    desired: { source: defaultScope, key: localRef },
  };
  frame.policy[1].desired = frame.policy[0].desired;
  publish();
  await expect(page.getByRole("checkbox", { name: "Work commits" }))
    .toBeChecked();
  await defaultPicker.click();
  const programs = page.getByRole("region", { name: "Programs", exact: true });
  const programRow = programs.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "Development", exact: true }),
  });
  await expect(programRow.getByText("Signing key", { exact: true }))
    .toBeVisible();
  const programPicker = programRow.getByRole("button", {
    name: /^Signing key:/,
  });
  await expect(programPicker).toHaveAccessibleName(
    /Work commits.*In effect: Default key/,
  );
  const executionPicker = programRow.getByRole("button", {
    name: /^New sessions run on:/,
  });
  await programPicker.scrollIntoViewIfNeeded();
  const execBox = (await executionPicker.boundingBox())!;
  const signBox = (await programPicker.boundingBox())!;
  expect(execBox.x + execBox.width).toBeLessThan(signBox.x);
  expect(
    Math.abs(
      (execBox.y + execBox.height / 2) - (signBox.y + signBox.height / 2),
    ),
  ).toBeLessThanOrEqual(1);
  await programPicker.click();
  const programScope = { kind: "program", id: program } as const;
  await page.getByRole("checkbox", { name: "Work commits" }).check();
  await receipt("signing.set", { scope: programScope, key: localRef }, {
    revision: frame.revision + 1,
  });
  function publishProgram(
    key: typeof localRef & { allowed?: (typeof localRef)[] },
  ) {
    frame.policy[1] = {
      scope: programScope,
      setting: key,
      desired: { source: programScope, key },
    };
    frame.policy[2].desired = frame.policy[1].desired;
    publish();
  }
  publishProgram(localRef);
  const allowed = [localRef, remoteRef];
  await page.getByRole("checkbox", { name: "Lab commits" }).check();
  await receipt("signing.set", {
    scope: programScope,
    key: { ...localRef, allowed },
  }, {
    revision: frame.revision + 1,
  });
  publishProgram({ ...localRef, allowed });
  await expect(page.getByRole("checkbox", { name: "Lab commits" }))
    .toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Work commits" }))
    .toBeChecked();
  await programRow.getByRole("button", { name: /^Use by default:/ }).click();
  await page.getByRole("option", { name: /^Lab commits/ }).click();
  const programKey = { ...remoteRef, allowed };
  await receipt("signing.set", { scope: programScope, key: programKey }, {
    revision: frame.revision + 1,
  });
  publishProgram(programKey);
  await expect(programPicker).toHaveAccessibleName(
    /2 keys, default: Lab commits.*In effect: Program Development/,
  );
  await programPicker.click();
  expect(await programPicker.boundingBox()).toEqual(signBox);
  await capture(page, info, state, "program-picker-closed");
  await capture(
    page,
    info,
    state,
    "program-picker-open",
    () => programPicker.click(),
  );

  await page.getByRole("button", { name: "Close settings", exact: true })
    .click();
  await page.locator(".otk-project-chip-trigger").click();
  await page.getByRole("menuitem", { name: "Edit project", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: /^Project settings:/ });
  const projectSigning = dialog.getByRole("region", {
    name: "Signing",
    exact: true,
  });
  await expect(projectSigning.getByText("In effect: Program Development"))
    .toBeVisible();
  const projectPicker = projectSigning.getByRole("button", {
    name: /^Signing key:/,
  });
  await capture(
    page,
    info,
    state,
    "project-picker",
    () => projectPicker.click(),
  );
  await projectPicker.click();
  await page.getByRole("checkbox", { name: "Work commits" }).check();
  const projectScope = { kind: "project", id: project } as const;
  const change: SigningSet = { scope: projectScope, key: localRef };
  await receipt("signing.set", change, { revision: frame.revision + 1 });
  await expect(
    projectSigning.getByText("Saving signing key...", { exact: true }),
  ).toBeVisible();
  frame.policy[2] = {
    scope: projectScope,
    setting: localRef,
    desired: { source: projectScope, key: localRef },
  };
  publish();
  await expect(
    projectSigning.getByText("In effect: This project", { exact: true }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: /^Close / }).click();

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await peerRow.getByRole("button", { name: "Remove", exact: true }).click();
  await receipt("signing.peers.remove", { id: peer.id }, {
    revision: frame.revision + 1,
  });
  frame.peers = [];
  frame.pool = [local];
  publish();
  await expect(peerRow).toHaveCount(0);
  await expect(pool.getByRole("group", { name: remote.label })).toHaveCount(0);
});

test.describe("SSH host aliases", () => {
  test.use({ profile: "signing-settings" });

  test("settings.signing-ssh-host-alias-crud", {
    tag: ["@menus", "@projects"],
  }, async ({ isolatedState: state, page }, info) => {
    const { home } = await state.controller.call<{ home: string }>(
      "writeHomeFiles",
      { lease: state.lease.lease, files: {} },
    );
    const exec = promisify(execFile);
    const agentDirectory = join(home, ".1password");
    const socket = join(agentDirectory, "agent.sock");
    const key = join(home, "fixture-signing-key");
    await mkdir(agentDirectory);
    await exec("ssh-keygen", [
      "-qt",
      "ed25519",
      "-N",
      "",
      "-C",
      "Alias key",
      "-f",
      key,
    ]);
    const { stdout } = await exec("ssh-agent", ["-s", "-a", socket]);
    const pid = /SSH_AGENT_PID=(\d+);/.exec(stdout)?.[1];
    expect(pid).toBeDefined();
    const env = { ...process.env, SSH_AUTH_SOCK: socket, SSH_AGENT_PID: pid };
    try {
      await exec("ssh-add", [key], { env });
      const session = await seed(state, "SSH host aliases");
      await openSession(state, page, session.id);
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const signing = page.getByRole("region", {
        name: "Signing",
        exact: true,
      });
      const volunteer = signing.getByRole("group", { name: "Alias key" })
        .getByRole("switch", { name: "Volunteer" });
      await volunteer.check();
      await expect(
        signing.getByRole("region", { name: "Key pool" })
          .getByText("Alias key"),
      ).toBeVisible();

      const card = signing.getByRole("region", { name: "SSH host aliases" });
      await expect(card.getByText("No SSH host aliases configured."))
        .toBeVisible();
      const alias = card.getByRole("textbox", { name: "Alias" });
      const hostname = card.getByRole("textbox", { name: "Hostname" });
      const user = card.getByRole("textbox", { name: "User" });
      const port = card.getByRole("spinbutton", { name: "Port" });
      await expect(port).toHaveValue("22");
      await alias.fill("aur-work");
      await hostname.fill("aur.example");
      await user.fill("aur");
      await card.getByRole("button", { name: /^Key:/ }).click();
      await page.getByRole("option", { name: /^Alias key/ }).click();
      await card.getByRole("button", { name: "Add alias" }).click();
      const row = card.getByRole("group", { name: "aur-work", exact: true });
      await expect(row).toContainText("aur@aur.example");
      await expect(row).toContainText("Alias key");
      await row.getByRole("button", { name: "Edit" }).click();
      await expect(alias).not.toBeEditable();
      await port.fill("2222");
      await card.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(row).not.toContainText(":2222");
      await row.getByRole("button", { name: "Edit" }).click();
      await port.fill("2222");
      await card.getByRole("button", { name: "Save alias" }).click();
      await expect(row).toContainText("aur@aur.example:2222");
      await capture(page, info, state, "ssh-host-aliases");

      await page.reload();
      const openSettings = page.getByRole("button", {
        name: "Settings",
        exact: true,
      });
      if (!await card.isVisible()) await openSettings.click();
      await expect(row).toContainText("aur@aur.example:2222");
      await row.getByRole("button", { name: "Remove" }).click();
      await expect(row).toHaveCount(0);
      await expect(card.getByText("No SSH host aliases configured."))
        .toBeVisible();
      expect((await state.product("signing.state", {})).sshHosts).toEqual([]);
    } finally {
      await exec("ssh-agent", ["-k"], { env });
    }
  });
});
