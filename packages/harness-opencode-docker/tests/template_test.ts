// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { stringify } from "@std/toml";
import { createHash } from "node:crypto";
import { dockerConfig } from "../config.ts";
import { ensureReleases } from "../releases.ts";
import {
  loadContainerTemplates,
  validateContainerTemplate,
} from "../template.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";

Deno.test("docker template loading validates user files independently of the shipped template", async () => {
  const root = await Deno.makeTempDir();
  try {
    const config = join(root, "config");
    const templates = join(config, "otk/templates");
    for (
      const path of [
        templates,
        join(root, "Projects"),
        join(root, ".config/opencode"),
      ]
    ) {
      await Deno.mkdir(path, { recursive: true });
    }
    await Deno.writeTextFile(
      join(templates, "personal.toml"),
      stringify({ ...SHIPPED_TEMPLATE, name: "personal", network: "host" }),
    );
    await Deno.writeTextFile(
      join(templates, "mismatch.toml"),
      stringify(SHIPPED_TEMPLATE),
    );
    await Deno.writeTextFile(
      join(templates, "secret.toml"),
      'env = ["TOKEN=do-not-log"\n',
    );
    await Deno.writeTextFile(
      join(templates, `${SHIPPED_TEMPLATE.name}.toml`),
      "",
    );
    const values = await loadContainerTemplates("other", {
      HOME: root,
      XDG_CONFIG_HOME: config,
    });
    assertEquals(values.map(({ name }) => name), [
      SHIPPED_TEMPLATE.name,
      "mismatch",
      `${SHIPPED_TEMPLATE.name}.toml`,
      "personal",
      "secret",
    ]);
    assert("config" in values[0]);
    assert("config" in values[3]);
    assertEquals(values[0].config.network, "pasta");
    assertEquals(values[3].config.network, "host");
    assertEquals(values[3].config.shared, [join(root, ".config/opencode")]);
    assertEquals(values[4], { name: "secret", error: "Invalid TOML syntax" });
    for (
      const [opencode, field] of [
        [{ ...SHIPPED_TEMPLATE.opencode, version: "2.3.2" }, "version"],
        [
          { ...SHIPPED_TEMPLATE.opencode, url: "http://example.test/opencode" },
          "url",
        ],
        [{ ...SHIPPED_TEMPLATE.opencode, sha256: "no" }, "sha256"],
      ] as const
    ) {
      await assertRejects(
        async () =>
          await dockerConfig(
            validateContainerTemplate(
              { ...SHIPPED_TEMPLATE, opencode },
              SHIPPED_TEMPLATE.name,
            ),
            "other",
            { HOME: root },
          ),
        Error,
        `opencode.${field}`,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("docker release cache validates both pins before publishing and reuses read-only binaries", async () => {
  const root = await Deno.makeTempDir();
  const releases = join(root, "otk/releases");
  const published = join(releases, "2.2.6-2.1.323");
  try {
    for (
      const path of [join(root, "Projects"), join(root, ".config/opencode")]
    ) {
      await Deno.mkdir(path, { recursive: true });
    }
    await Deno.writeTextFile(join(root, "opencode"), "mock opencode binary");
    const archive = await new Deno.Command("tar", {
      args: ["-czf", "-", "-C", root, "opencode"],
    }).output();
    assert(archive.success);
    const claude = new TextEncoder().encode("mock claude binary");
    const sha256 = (value: Uint8Array) =>
      createHash("sha256").update(value).digest("hex");
    const template = {
      ...SHIPPED_TEMPLATE,
      opencode: {
        ...SHIPPED_TEMPLATE.opencode,
        sha256: sha256(archive.stdout),
      },
      claude: { ...SHIPPED_TEMPLATE.claude, sha256: sha256(claude) },
    };
    const config = await dockerConfig(template, "other", {
      HOME: root,
      XDG_DATA_HOME: root,
    });
    const signal = new AbortController().signal;
    const calls: string[] = [];
    let match = false;
    const fetcher: typeof fetch = (url) => {
      calls.push(String(url));
      if (String(url) === template.opencode.url) {
        return Promise.resolve(new Response(archive.stdout));
      }
      return Promise.resolve(new Response(match ? claude : "bad"));
    };
    await assertRejects(
      () => ensureReleases(config, signal, fetcher),
      Error,
      "SHA-256 mismatch for Claude Code",
    );
    assertEquals(Array.from(Deno.readDirSync(releases)), []);
    calls.length = 0;
    match = true;
    const first = await ensureReleases(config, signal, fetcher);
    assertEquals(await ensureReleases(config, signal, fetcher), first);
    assertEquals(calls, [template.opencode.url, template.claude.url]);
    assertEquals(
      await Deno.readTextFile(first.opencode),
      "mock opencode binary",
    );
    assertEquals(await Deno.readFile(first.claude!), claude);
    for (const path of [first.opencode, first.claude!, published]) {
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o555);
    }
  } finally {
    await Deno.chmod(published, 0o700).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
});
