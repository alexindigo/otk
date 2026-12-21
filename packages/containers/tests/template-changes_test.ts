// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { OperationFailure } from "@otk/protocol";
import { resolveDockerConfig, templateOf } from "../config.ts";
import {
  launchFingerprint,
  loadSnapshot,
  saveSnapshot,
  snapshotFile,
} from "../snapshot.ts";
import { requireIdle } from "../instance.ts";
import { templateChanges, templateUpdate } from "../template-changes.ts";
import { isInjected } from "../template.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";

const config = resolveDockerConfig(
  {
    ...SHIPPED_TEMPLATE,
    mounts: ["~/Projects", "~/Sources", "~/Scratch"],
    shared: ["~/Shared"],
    readonly: [],
    env: ["ONE=private", "TWO=private"],
  },
  "other",
  { HOME: "/home/example" },
);

Deno.test("templateChanges distinguishes effective settings from label and order", () => {
  assertEquals(
    templateChanges(config, {
      ...config,
      label: "Renamed",
      env: config.env.toReversed(),
      mounts: [config.mounts[0], config.mounts[2], config.mounts[1]],
    }),
    [],
  );
  assertEquals(
    templateChanges(config, {
      ...config,
      mounts: [config.mounts[1], config.mounts[0], config.mounts[2]],
    }),
    ["Working directory: ~/Sources"],
  );
});

Deno.test("templateChanges summarizes every launch-affecting field without credentials", () => {
  assert(isInjected(config));
  assertEquals(
    templateChanges(config, {
      ...config,
      mounts: [config.mounts[0], "/home/example/Code"],
      shared: [],
      readonly: config.shared,
      image: "example/image:next",
      network: config.network === "host" ? "pasta" : "host",
      opencode_config: "/home/example/Code/settings.json",
      env: ["ONE=secret", "TWO=private"],
      opencode: { ...config.opencode, url: "https://example.test/private-url" },
      claude: config.claude ? undefined : config.opencode,
    }),
    [
      "- mount ~/Sources",
      "- mount ~/Scratch",
      "+ mount ~/Code",
      "- shared mount ~/Shared",
      "+ read-only mount ~/Shared",
      "Image: example/image:next",
      `Network: ${config.network === "host" ? "pasta" : "host"}`,
      "OpenCode config changed",
      "Environment changed",
      "OpenCode release pin changed",
      "Claude Code release pin changed",
    ],
  );
});

Deno.test("templateChanges reports kind transitions and same-tag image updates", () => {
  const { name, label, image, network, mounts, shared, readonly, env, home } =
    config;
  const bundled = resolveDockerConfig(
    { name, label, image, network, mounts, shared, readonly, env },
    "other",
    { HOME: home },
  );
  assertEquals(templateChanges(config, bundled, true), [
    "Image updated",
    "Template kind: bundled",
  ]);
  assertEquals(templateChanges(bundled, config), ["Template kind: injected"]);
  assertEquals(templateChanges(bundled, bundled, true), ["Image updated"]);
  assertEquals(
    templateChanges(
      config,
      { ...bundled, image: "next:tag", readonly: shared },
      true,
    ),
    ["+ read-only mount ~/Shared", "Image: next:tag", "Template kind: bundled"],
  );
});

Deno.test("templateUpdate is same-name, retains custody and preflights the proposed mounts", async () => {
  const home = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(home, "Projects"));
    await Deno.mkdir(join(home, "Sources"));
    const template = {
      ...SHIPPED_TEMPLATE,
      mounts: ["~/Projects"],
      shared: [],
      readonly: [],
    };
    const snapshot = {
      config: {
        ...resolveDockerConfig(template, "other", { HOME: home }),
        data: join(home, "private", "other"),
        releases: join(home, "cache"),
        install: "owner",
      },
      stopped: false,
      port: 4096,
      password: "private",
    };
    assertEquals(await templateUpdate(undefined, []), undefined);
    assertEquals(
      await templateUpdate(snapshot, [{ name: "other-template", template }]),
      { error: `Container template ${template.name} not found` },
    );
    assertEquals(
      await templateUpdate(snapshot, [{
        name: template.name,
        error: "Invalid TOML syntax",
      }]),
      { error: "Invalid TOML syntax" },
    );
    assertEquals(
      await templateUpdate(snapshot, [{ name: template.name, template }]),
      undefined,
    );
    const update = await templateUpdate(snapshot, [{
      name: template.name,
      template: { ...template, mounts: ["~/Projects", "~/Sources"] },
    }]);
    assertEquals(update, {
      changes: ["+ mount ~/Sources"],
      config: {
        ...snapshot.config,
        mounts: [join(home, "Projects"), join(home, "Sources")],
      },
    });
    assertEquals(
      await templateUpdate(snapshot, [{
        name: template.name,
        template: { ...template, mounts: ["~/Missing"] },
      }]),
      { error: `mounts: directory does not exist: ${join(home, "Missing")}` },
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("requireIdle refuses live sessions with the count", async () => {
  const signal = new AbortController().signal;
  await requireIdle(() => Promise.resolve(0), signal);
  const error = await assertRejects(
    () => requireIdle(() => Promise.resolve(2), signal),
    OperationFailure,
  );
  assertEquals(error.facts?.reason, "Busy: 2 active sessions");
});

Deno.test("templateUpdate uses the frozen Git recipe and reports the legacy mount removal", async () => {
  const home = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(home, "Projects"));
    const template = {
      ...SHIPPED_TEMPLATE,
      mounts: ["~/Projects"],
      shared: [],
      readonly: [],
    };
    const config = resolveDockerConfig(template, "other", { HOME: home });
    const catalog = [{ name: template.name, template }];
    const snapshot = {
      config,
      stopped: false,
      port: 4096,
      password: "b".repeat(64),
    };
    await Deno.mkdir(join(config.data, "otk"), { recursive: true });
    const { "core.sshcommand": _auth, ...oldGitConfig } = config.gitConfig;
    const old = {
      ...snapshot,
      config: {
        ...config,
        gitConfig: {
          ...oldGitConfig,
          "gpg.ssh.program": "/previous-default",
        },
      },
    };
    await saveSnapshot(old);
    const frozen = await loadSnapshot(config);
    assertEquals(
      await launchFingerprint(frozen!),
      await launchFingerprint(old),
    );
    const difference = await templateUpdate(frozen, catalog);
    assertEquals(difference, {
      config: { ...config, install: undefined },
      changes: [
        "+ git core.sshcommand",
        "- git gpg.ssh.program=/previous-default",
        `+ git gpg.ssh.program=${home}/.local/bin/git-ssh-sign`,
      ],
    });

    await Deno.writeTextFile(
      snapshotFile(config.data),
      JSON.stringify({
        schema: 2,
        template: templateOf(config),
        home,
        port: snapshot.port,
        password: snapshot.password,
        stopped: false,
        signing: { compatibility: true },
      }),
      { mode: 0o600 },
    );
    const legacy = await loadSnapshot(config);
    const migrated = await templateUpdate(legacy, catalog);
    assertEquals(migrated, {
      config: { ...config, install: undefined },
      changes: [
        "- git commit.gpgsign",
        "+ git core.sshcommand",
        "- git gpg.ssh.defaultkeycommand",
        "+ git gpg.ssh.defaultkeycommand",
        "- git gpg.ssh.program=/usr/local/bin/otk-git-sign",
        `+ git gpg.ssh.program=${home}/.local/bin/git-ssh-sign`,
        "- git tag.gpgsign",
        "- mount /opt/1Password/op-ssh-sign",
      ],
    });
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
