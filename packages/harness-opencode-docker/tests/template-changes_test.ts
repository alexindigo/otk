// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { OperationFailure } from "@otk/protocol";
import { resolveDockerConfig } from "../config.ts";
import { requireIdle } from "../instance.ts";
import { templateChanges, templateUpdate } from "../template-changes.ts";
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
