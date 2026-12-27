// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { dirname, join } from "@std/path";
import { stringify } from "@std/toml";
import { createHash } from "node:crypto";
import {
  createDockerProfile,
  demoteDockerProfile,
  dockerConfig,
  dockerConfigForProfile,
  dockerDigestPath,
  loadContainerTemplates,
  loadDockerProfile,
  promoteDockerProfile,
  recordedDockerProfiles,
} from "../config.ts";
import { dockerPaths } from "../instance.ts";
import { ensureReleases } from "../releases.ts";
import {
  isInjected,
  parseTemplate,
  templateKind,
  validateContainerTemplate,
} from "../template.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";
import { register, RegistrationMismatch } from "../registration.ts";

const primaryPin = "opencode";
const secondaryPin = "claude";

Deno.test("template kinds are inferred or asserted without persisting kind", () => {
  const name = SHIPPED_TEMPLATE.name;
  const { [primaryPin]: primary, [secondaryPin]: secondary, ...base } =
    SHIPPED_TEMPLATE;
  const inferred = validateContainerTemplate(base, name);
  assertEquals(templateKind(inferred), "bundled");
  assertEquals(isInjected(inferred), false);
  const asserted = parseTemplate(`kind = "bundled"\n${stringify(base)}`);
  assertEquals(validateContainerTemplate(asserted, name), inferred);
  assertEquals(Object.hasOwn(inferred, primaryPin), false);
  assertEquals(Object.hasOwn(inferred, "kind"), false);

  const withPrimary = { ...base, [primaryPin]: primary };
  const injected = validateContainerTemplate(withPrimary, name);
  assert(isInjected(injected));
  assertEquals(templateKind(injected), "injected");
  assertEquals(
    validateContainerTemplate({ ...withPrimary, kind: "injected" }, name),
    injected,
  );
  assertEquals(Object.hasOwn(injected, "kind"), false);
  assertEquals(
    templateKind(validateContainerTemplate(SHIPPED_TEMPLATE, name)),
    "injected",
  );

  const withSecondary = { ...base, [secondaryPin]: secondary };
  for (
    const [input, message] of [
      [{ ...base, kind: "native" }, 'kind: expected "bundled" or "injected"'],
      [{ ...base, kind: 1 }, "kind: expected"],
      [{ ...base, kind: "injected" }, `${primaryPin}: expected a table`],
      [withSecondary, `${secondaryPin}: requires [${primaryPin}]`],
      ...[withPrimary, withSecondary, SHIPPED_TEMPLATE].map((template) =>
        [
          { ...template, kind: "bundled" },
          'kind "bundled" cannot declare',
        ] as const
      ),
    ] as const
  ) {
    assertThrows(() => validateContainerTemplate(input, name), Error, message);
  }
});

Deno.test("an already launched 2.2.6 container remains valid after the shipped template changes", async () => {
  const root = await Deno.makeTempDir();
  try {
    const previous = validateContainerTemplate({
      ...SHIPPED_TEMPLATE,
      [primaryPin]: { ...SHIPPED_TEMPLATE[primaryPin], version: "2.2.6" },
    }, SHIPPED_TEMPLATE.name);
    assert(isInjected(previous));
    const path = join(root, "service.json");
    const signal = AbortSignal.timeout(2000);
    const launch = (version: string) => () =>
      Promise.resolve(Response.json({ version, pid: 42 }));
    const args = [
      path,
      "http://127.0.0.1:4000",
      "fixture-password",
      previous[primaryPin].version,
      signal,
      1000,
    ] as const;
    const admitted = await register(...args, launch("2.2.6"));
    assertEquals(admitted.version, "2.2.6");
    assertEquals(await register(...args, launch("2.2.6"), true), admitted);
    await assertRejects(
      () => register(...args, launch("2.5.1"), true),
      RegistrationMismatch,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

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
    const values = await loadContainerTemplates({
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
    assert("template" in values[0]);
    assert("template" in values[3]);
    assertEquals(Object.hasOwn(values[3].template, "instance"), false);
    assertEquals(Object.hasOwn(values[3].template, "data"), false);
    assertEquals(values[0].template.network, "pasta");
    assertEquals(values[3].template.network, "host");
    assertEquals(values[3].template.shared, [join(root, ".config/opencode")]);
    assertEquals(values[4], { name: "secret", error: "Invalid TOML syntax" });
    for (
      const [pin, field] of [
        [{ ...SHIPPED_TEMPLATE[primaryPin], version: "1.19.3" }, "version"],
        [
          {
            ...SHIPPED_TEMPLATE[primaryPin],
            url: "http://example.test/opencode",
          },
          "url",
        ],
        [{ ...SHIPPED_TEMPLATE[primaryPin], sha256: "no" }, "sha256"],
      ] as const
    ) {
      await assertRejects(
        async () =>
          await dockerConfig(
            validateContainerTemplate(
              { ...SHIPPED_TEMPLATE, [primaryPin]: pin },
              SHIPPED_TEMPLATE.name,
            ),
            "other",
            { HOME: root },
          ),
        Error,
        `${primaryPin}.${field}`,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("materialized profiles survive reload and never reuse private paths", async () => {
  const root = await Deno.makeTempDir();
  try {
    const env = { HOME: root };
    const state = join(root, "state");
    const template = { ...SHIPPED_TEMPLATE, shared: [] };
    await Deno.mkdir(join(root, "Projects"));
    const occupied = "a".repeat(20);
    const orphan = "b".repeat(20);
    const ids = [
      occupied,
      orphan,
      "c".repeat(20),
      "c".repeat(20),
      "d".repeat(20),
    ];
    const digest = dockerDigestPath(state, `p-${orphan}`);
    await Deno.mkdir(digest, { recursive: true });
    const owner = { kind: "program", id: "stable-program-id" } as const;
    const make = (generation: number) =>
      createDockerProfile(template, owner, generation, state, env, (args) => {
        assertEquals(args.slice(0, 2), ["container", "exists"]);
        return Promise.resolve({
          code: args[2] === `otk-oc-p-${occupied}` ? 0 : 1,
          stdout: "",
          stderr: "",
        });
      }, () => ids.shift()!);
    const first = await make(1);
    const second = await make(2);
    assertEquals(ids, []);
    assertEquals(first.key, `p-${"c".repeat(20)}`);
    assertEquals(second.key, `p-${"d".repeat(20)}`);
    assertEquals(
      first.install,
      createHash("sha256").update(state).digest("hex"),
    );
    assertEquals(first.install, second.install);
    for (const profile of [first, second]) {
      assertEquals(profile.owner, owner);
      assertEquals(await loadDockerProfile(profile.key, state, env), profile);
      const record = join(profile.dataDir, "otk/profile.json");
      assertEquals((await Deno.stat(record)).mode! & 0o777, 0o600);
      await assertRejects(
        () => loadDockerProfile(profile.key, join(root, "foreign"), env),
        Error,
        "for this installation",
      );
    }
    const a = dockerConfigForProfile(first, env);
    const b = dockerConfigForProfile(second, env);
    assertEquals(a.releases, b.releases);
    assert(dockerPaths(a).home !== dockerPaths(b).home);
    assert(dockerPaths(a).control !== dockerPaths(b).control);
    assert(
      dockerDigestPath(state, a.instance) !==
        dockerDigestPath(state, b.instance),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("staged docker profiles persist across reload and promoteDockerProfile clears staged atomically", async () => {
  const root = await Deno.makeTempDir();
  try {
    const env = { HOME: root };
    const state = join(root, "state");
    const template = { ...SHIPPED_TEMPLATE, shared: [] };
    await Deno.mkdir(join(root, "Projects"));
    const owner = { kind: "program", id: "upgrade-program" } as const;
    const ids = ["a".repeat(20), "b".repeat(20)];
    const runner = () => Promise.resolve({ code: 1, stdout: "", stderr: "" });
    const base = await createDockerProfile(
      template,
      owner,
      1,
      state,
      env,
      runner,
      () => ids.shift()!,
    );
    const staged = await createDockerProfile(
      template,
      owner,
      2,
      state,
      env,
      runner,
      () => ids.shift()!,
      { staged: true },
    );
    assertEquals(base.staged, undefined);
    assertEquals(staged.staged, true);
    const reloadedStaged = await loadDockerProfile(staged.key, state, env);
    assertEquals(reloadedStaged, staged);
    assertEquals(reloadedStaged.staged, true);

    const invalid: string[] = [];
    const discoveredBefore = await recordedDockerProfiles(
      state,
      env,
      (key) => invalid.push(key),
    );
    assertEquals(invalid, []);
    const byKeyBefore = new Map(discoveredBefore.map((p) => [p.key, p]));
    assertEquals(byKeyBefore.get(base.key)?.staged, undefined);
    assertEquals(byKeyBefore.get(staged.key)?.staged, true);

    const promoted = await promoteDockerProfile(staged);
    assertEquals(promoted.staged, false);
    const recordPath = join(staged.dataDir, "otk/profile.json");
    assertEquals((await Deno.stat(recordPath)).mode! & 0o777, 0o600);
    assertEquals(JSON.parse(await Deno.readTextFile(recordPath)).staged, false);

    const reloadedPromoted = await loadDockerProfile(staged.key, state, env);
    assertEquals(reloadedPromoted, promoted);
    assertEquals(reloadedPromoted.staged, false);

    const discoveredAfter = await recordedDockerProfiles(
      state,
      env,
      (key) => invalid.push(key),
    );
    assertEquals(invalid, []);
    const byKeyAfter = new Map(discoveredAfter.map((p) => [p.key, p]));
    assertEquals(byKeyAfter.get(staged.key)?.staged, false);

    const demoted = await demoteDockerProfile(promoted);
    assertEquals(demoted.staged, true);
    assertEquals((await Deno.stat(recordPath)).mode! & 0o777, 0o600);
    assertEquals(JSON.parse(await Deno.readTextFile(recordPath)).staged, true);
    assertEquals(await loadDockerProfile(staged.key, state, env), demoted);

    await assertRejects(
      () =>
        promoteDockerProfile({
          ...staged,
          install: "f".repeat(64),
        }),
      Error,
      "for this installation",
    );
    await assertRejects(
      () =>
        demoteDockerProfile({
          ...promoted,
          install: "f".repeat(64),
        }),
      Error,
      "for this installation",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("docker release cache validates both pins before publishing and reuses read-only binaries", async () => {
  const root = await Deno.makeTempDir();
  const releases = join(root, "otk/releases");
  const published = join(
    releases,
    `${SHIPPED_TEMPLATE.opencode.version}-${SHIPPED_TEMPLATE.claude.version}`,
  );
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
    assert(isInjected(config));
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
    const updated = new TextEncoder().encode("mock Claude repin");
    const next = await ensureReleases(
      {
        ...config,
        claude: { ...template.claude, sha256: sha256(updated) },
      },
      signal,
      (url) =>
        String(url) === template.opencode.url
          ? Promise.resolve(new Response(archive.stdout))
          : Promise.resolve(new Response(updated)),
    );
    assert(next.claude !== first.claude);
    assertEquals(await Deno.readFile(next.claude!), updated);
    assertEquals(await Deno.readFile(first.claude!), claude);
    await Deno.chmod(dirname(next.opencode), 0o700);
  } finally {
    await Deno.chmod(published, 0o700).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
});
