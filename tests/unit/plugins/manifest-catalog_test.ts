// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { parseJson } from "@otk/json";
import {
  approveUserPlugin,
  PluginCatalog,
  pluginDigest,
  prepareUserPlugin,
  snapshotSkills,
} from "../../../core/plugins/catalog.ts";
import {
  pluginNamespace,
  validateManifest,
  validateSkills,
  validateTools,
} from "../../../core/plugins/manifest.ts";
import { tempDir, test } from "../../support/resources.ts";
import { fixtureManifest, writePlugin } from "./fixtures.ts";

Deno.test("plugin tools validate names, JSON schemas, hints, limits and server requirement", () => {
  const tool = {
    name: "create",
    description: "Create a ticket",
    inputSchema: { type: "object" },
  };
  assertEquals(validateTools([tool], "example"), [{
    ...tool,
    readOnlyHint: false,
  }]);
  assertEquals(validateTools(undefined, "example"), undefined);
  assertEquals(
    validateTools(
      Array.from({ length: 32 }, (_, i) => ({ ...tool, name: `tool_${i}` })),
      "example",
    )?.length,
    32,
  );
  for (
    const value of [
      null,
      {},
      Array(33).fill(tool),
      [tool, tool],
      ...["Bad", "", "a".repeat(49), "a.b"].map((name) => [{ ...tool, name }]),
      ...["", "\n", "x".repeat(513)].map((
        description,
      ) => [{ ...tool, description }]),
      ...[null, [], { type: "array" }, { type: "object", default: undefined }, {
        type: "object",
        default: NaN,
      }, { type: "object", description: "x".repeat(16384) }].map((
        inputSchema,
      ) => [{ ...tool, inputSchema }]),
      [{ ...tool, readOnlyHint: 1 }],
      [{ ...tool, unknown: true }],
    ]
  ) assertThrows(() => validateTools(value, "example"), TypeError);
  assertThrows(() => validateTools([tool], "p".repeat(55)), TypeError);
  assertThrows(
    () =>
      validateManifest(
        { ...fixtureManifest(), runtime: {}, tools: [tool] },
        "example",
      ),
    TypeError,
    "runtime.server",
  );
  assertEquals(
    validateTools([{ ...tool, readOnlyHint: true }], "p".repeat(53))?.[0]
      .readOnlyHint,
    true,
  );
});
Deno.test("plugin skills validate contained directories and do not require a Worker", () => {
  const skill = { name: "ticketing", path: "skills/ticketing" };
  assertEquals(
    validateManifest(
      { ...fixtureManifest(), runtime: {}, skills: [skill] },
      "example",
    ).skills,
    [skill],
  );
  assertEquals(validateSkills(undefined), undefined);
  for (
    const value of [
      null,
      {},
      [skill, skill],
      Array(9).fill(skill),
      ...[
        "",
        "../x",
        "/x",
        "a/",
        "a//b",
        "a/./b",
        "a\\b",
        "a:b",
        "a%20",
        "a?b",
        "a#b",
        "x".repeat(201),
      ].map((path) => [{ ...skill, path }]),
      ...["Bad", "", "x".repeat(65)].map((name) => [{ ...skill, name }]),
      [{ ...skill, unknown: true }],
    ]
  ) assertThrows(() => validateSkills(value), TypeError);
});
Deno.test("verified skills require bounded UTF-8 YAML metadata and include only their companions", () => {
  const manifest = validateManifest({
    ...fixtureManifest(),
    runtime: {},
    skills: [{ name: "ticketing", path: "skills/ticketing" }],
  }, "example");
  function files(markdown: string | Uint8Array) {
    return [
      {
        path: "skills/ticketing/SKILL.md",
        bytes: typeof markdown === "string"
          ? new TextEncoder().encode(markdown)
          : markdown,
      },
      { path: "skills/ticketing/references/state.md", bytes: new Uint8Array() },
      { path: "skills/ticketing-other/secret.md", bytes: new Uint8Array() },
    ];
  }
  const valid =
    "---\nname: ticketing\ndescription: >-\n  Use the ticket\n  workflow.\n---\n# Tickets";
  assertEquals(snapshotSkills(files(valid), manifest), [{
    name: "ticketing",
    path: "skills/ticketing",
    description: "Use the ticket workflow.",
    files: ["SKILL.md", "references/state.md"],
  }]);
  for (
    const text of [
      "no metadata",
      "---\nname: other\ndescription: Test\n---",
      "---\nname: ticketing\n---",
      "---\ndescription: Test\n---",
      "---\nname: ticketing\ndescription: ''\n---",
      "---\nname: ticketing\ndescription: 123\n---",
      `---\nname: ticketing\ndescription: ${"x".repeat(513)}\n---`,
      valid + "x".repeat(65536),
      new Uint8Array([255]),
    ]
  ) assertThrows(() => snapshotSkills(files(text), manifest));
  assertThrows(() => snapshotSkills([], manifest), TypeError);
});
test("skills-only catalog prepares the approved snapshot without a server", async () => {
  const root = await tempDir("skill-catalog-"), builtin = join(root, "builtin");
  const directory = await writePlugin(builtin);
  await Deno.mkdir(join(directory, "skills/tickets"), { recursive: true });
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      ...fixtureManifest(),
      runtime: {},
      skills: [{ name: "tickets", path: "skills/tickets" }],
    }),
  );
  await Deno.writeTextFile(
    join(directory, "skills/tickets/SKILL.md"),
    "---\nname: tickets\ndescription: Track tickets\n---\nWorkflow",
  );
  const catalog = new PluginCatalog(root, builtin);
  const entry = (await catalog.discover())[0];
  assertEquals(entry.error, undefined);
  const installation = await catalog.prepare(entry);
  assertEquals(installation.entry, undefined);
  assertEquals(installation.skills, entry.skills);
  assert(installation.assets.has("skills/tickets/SKILL.md"));
});

Deno.test("panels validate bounded identity, text and contained asset paths and require a client", () => {
  const panel = { id: "board", title: "Board", icon: "baby" };
  const manifest = {
    ...fixtureManifest(),
    runtime: { client: "ui.mjs" },
    ui: { panels: [panel] },
  };
  assertEquals(validateManifest(manifest, "example").ui.panels, [panel]);
  const custom = {
    ...panel,
    id: "p".repeat(32),
    icon: "icons/board.svg",
    styles: "ui/board.css",
    description: "A board",
  };
  assertEquals(
    validateManifest({ ...manifest, ui: { panels: [custom] } }, "example").ui
      .panels,
    [custom],
  );
  for (
    const panels of [
      null,
      {},
      Array(5).fill(panel),
      [panel, panel],
      ...["Bad", "x".repeat(33), "-x", "../x"].map((id) => [{ ...panel, id }]),
      ...["", "\n", "x".repeat(61)].map((title) => [{ ...panel, title }]),
      ...["", "\n", "x".repeat(201)].map((
        description,
      ) => [{ ...panel, description }]),
      ...[
        "unknown",
        "../i.svg",
        "/i.svg",
        "a\\i.svg",
        "a:icon.svg",
        "%2e.svg",
        "i.svg?q",
        "i.svg#x",
      ].map((icon) => [{ ...panel, icon }]),
      ...["../x.css", "/x.css", "x.js", "x.css%20", "a//x.css"].map((
        styles,
      ) => [{ ...panel, styles }]),
      [{ ...panel, unknown: true }],
    ]
  ) {
    assertThrows(
      () => validateManifest({ ...manifest, ui: { panels } }, "example"),
      TypeError,
    );
  }
  assertThrows(
    () => validateManifest({ ...manifest, runtime: {} }, "example"),
    TypeError,
    "runtime.client",
  );
  assertEquals(
    validateManifest(
      { ...manifest, runtime: {}, ui: { panels: [] } },
      "example",
    ).ui.panels,
    [],
  );
});

test("catalog validates panel files and exposes verified icons and client-only installation assets", async () => {
  const root = await tempDir("panel-catalog-"), builtin = join(root, "builtin");
  const directory = await writePlugin(builtin);
  const manifest = {
    ...fixtureManifest(),
    runtime: { client: "client.js" },
    ui: {
      panels: [{
        id: "board",
        title: "Board",
        icon: "icon.svg",
        styles: "panel.css",
      }],
    },
  };
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify(manifest),
  );
  await Deno.writeTextFile(
    join(directory, "client.js"),
    "export function mountPanel() {}",
  );
  const catalog = new PluginCatalog(root, builtin);
  assert((await catalog.discover())[0].error);
  await Deno.writeTextFile(join(directory, "icon.svg"), "<svg/>");
  assert((await catalog.discover())[0].error);
  await Deno.writeTextFile(join(directory, "panel.css"), "p { color: red; }");
  const entry = (await catalog.discover())[0];
  assertEquals(
    entry.panels?.[0].iconDataUri,
    "data:image/svg+xml;base64,PHN2Zy8+",
  );
  const installation = await catalog.prepare(entry);
  assertEquals(installation.entry, undefined);
  assertEquals(installation.panels, entry.panels);
  assertEquals(
    new TextDecoder().decode(installation.assets.get("icon.svg")),
    "<svg/>",
  );
  await Deno.writeTextFile(
    join(directory, "icon.svg"),
    "x".repeat(32 * 1024 + 1),
  );
  assert((await catalog.discover())[0].error);
  await Deno.writeFile(join(directory, "icon.svg"), new Uint8Array([255]));
  assert((await catalog.discover())[0].error);
});

Deno.test("file renderer declarations normalize extensions without excluding other capabilities", () => {
  const decl = {
    id: "markdown",
    label: "Markdown",
    extensions: [".MD", ".markdown"],
  };
  const parsed = validateManifest({
    ...fixtureManifest(),
    fileRenderers: [decl],
  }, "example");
  assertEquals(parsed.fileRenderers, [{
    ...decl,
    extensions: [".md", ".markdown"],
    supportsLineHighlight: false,
  }]);
  assertEquals(parsed.capabilities.sendPrompt, true);
  assertEquals(parsed.ui.composerControls.length, 1);
  for (
    const fileRenderers of [
      null,
      {},
      Array(5).fill(decl),
      [{ ...decl, id: "../bad" }],
      [decl, decl],
      [{ ...decl, label: "\n" }],
      [{ ...decl, label: "x".repeat(81) }],
      [{ ...decl, extensions: [] }],
      [{ ...decl, extensions: ["md"] }],
      [{ ...decl, extensions: [".min.js"] }],
      [{ ...decl, extensions: [".md", ".MD"] }],
      [{ ...decl, extensions: Array(17).fill(".md") }],
      [{ ...decl, extensions: [".with/slash"] }],
      [{ ...decl, supportsLineHighlight: 1 }],
      [{ ...decl, unknown: true }],
    ]
  ) {
    assertThrows(
      () =>
        validateManifest({ ...fixtureManifest(), fileRenderers }, "example"),
      TypeError,
    );
  }
  assertThrows(
    () =>
      validateManifest({
        ...fixtureManifest(),
        runtime: {},
        fileRenderers: [decl],
      }, "example"),
    TypeError,
  );
});

Deno.test("manifest validates identity, paths, capabilities, hooks and bounded declarations", () => {
  const valid = validateManifest(fixtureManifest(), "example");
  assertEquals(valid.id, "example");
  assertEquals(valid.capabilities.sendPrompt, true);
  assertEquals(
    pluginNamespace("builtin", "example"),
    "otk-plugin:builtin:example",
  );
  assertEquals(pluginNamespace("user", "example"), "otk-plugin:user:example");
  assertThrows(() => pluginNamespace("user", "../escape"), TypeError);
  const edits: Record<string, unknown>[] = [
    { manifestVersion: 2 },
    { id: "claimed" },
    { id: "../example" },
    { name: "\n" },
    { name: "x".repeat(101) },
    { surprise: true },
    { hooks: ["unknown"] },
    { hooks: ["session.settled", "session.settled"] },
    { capabilities: { network: true } },
    { capabilities: { network: false, sendPrompt: "yes" } },
    ...[
      "../bad.js",
      "/bad.js",
      "a/../bad.js",
      "a\\bad.js",
      "file:a.js",
      "a.ts",
      "a.js?x",
      "%2e/a.js",
    ].map((server) => ({ runtime: { server } })),
    { ui: { composerControls: Array(5).fill(valid.ui.composerControls[0]) } },
    { ui: { composerControls: Array(2).fill(valid.ui.composerControls[0]) } },
    ...[
      { icon: "unknown" },
      { kind: "button" },
      { slot: "other" },
      { after: "send" },
      { label: "\n" },
      { rootOnly: 1 },
      { rootOnly: false },
      { rootOnly: undefined },
    ].map((edit) => ({
      ui: { composerControls: [{ ...valid.ui.composerControls[0], ...edit }] },
    })),
  ];
  for (const edit of edits) {
    assertThrows(
      () => validateManifest({ ...fixtureManifest(), ...edit }, "example"),
      TypeError,
    );
  }
  const minimal = fixtureManifest();
  delete minimal.ui;
  minimal.capabilities = { network: false };
  assertEquals(validateManifest(minimal, "example").ui.composerControls, []);
  assertEquals(
    validateManifest(minimal, "example").capabilities.sendPrompt,
    false,
  );
});

test("catalog hashes every regular file and stages approved bytes independently of live mutations", async () => {
  const state = await tempDir("plugin-catalog-");
  const directory = await writePlugin(join(state, "plugins"));
  const before = await pluginDigest(directory);
  await Deno.mkdir(join(directory, "assets"));
  await Deno.writeTextFile(
    join(directory, "assets", "unused.txt"),
    "not imported",
  );
  const after = await pluginDigest(directory);
  assert(before !== after);
  const approved = await approveUserPlugin(directory, state);
  assertEquals(approved.digest, after);
  assertEquals(await pluginDigest(approved.installation.readRoot), after);
  assert(
    approved.installation.readRoot.includes(`/plugin-staging/example/${after}`),
  );
  assert(approved.installation.entry?.href.startsWith("file://"));
  const again = await prepareUserPlugin(directory, state, after);
  assertEquals(again.readRoot, approved.installation.readRoot);
  await Deno.writeTextFile(
    join(directory, "service.js"),
    "throw new Error('substituted')",
  );
  await assertRejects(
    () => prepareUserPlugin(directory, state, after),
    TypeError,
    "approval expired",
  );
  assertEquals(
    await Deno.readTextFile(join(again.readRoot, "service.js")),
    "export function activate() {}",
  );
});

Deno.test("optional runtime, hooks and capabilities normalize without relaxing strict paths", () => {
  const minimal = {
    manifestVersion: 1,
    id: "example",
    name: "Example",
    version: "1",
  };
  const parsed = validateManifest(minimal, "example");
  assertEquals(parsed.runtime, undefined);
  assertEquals(parsed.hooks, []);
  assertEquals(parsed.capabilities, { network: false, sendPrompt: false });
  assertEquals(
    validateManifest({ ...minimal, runtime: {} }, "example").runtime,
    {},
  );
  assertEquals(
    validateManifest(
      { ...minimal, runtime: { client: "ui/index.mjs" } },
      "example",
    ).runtime,
    { client: "ui/index.mjs" },
  );
  for (
    const runtime of [
      null,
      { extra: "x.js" },
      { client: "../x.js" },
      { client: "/x.js" },
      { client: "x.ts" },
      { server: null },
    ]
  ) {
    assertThrows(
      () => validateManifest({ ...minimal, runtime }, "example"),
      TypeError,
    );
  }
});

test("catalog digests built-ins deterministically and prepares worker-free installations", async () => {
  const state = await tempDir("plugin-optional-"),
    builtins = join(state, "builtins");
  const directory = await writePlugin(builtins);
  const manifest = fixtureManifest();
  delete manifest.runtime;
  delete manifest.hooks;
  delete manifest.capabilities;
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify(manifest),
  );
  const catalog = new PluginCatalog(state, builtins);
  let entry = (await catalog.discover())[0];
  assertEquals(entry.digest, await pluginDigest(directory));
  assertEquals((await catalog.discover())[0].digest, entry.digest);
  assertEquals((await catalog.prepare(entry)).entry, undefined);
  manifest.runtime = { client: "ui.mjs" };
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify(manifest),
  );
  assert((await catalog.discover())[0].error);
  await Deno.writeTextFile(join(directory, "ui.mjs"), "export {};");
  entry = (await catalog.discover())[0];
  assert(!entry.error);
  assertEquals((await catalog.prepare(entry)).entry, undefined);
  assertEquals(entry.digest, await pluginDigest(directory));
});

test("user trees reject root, nested and unused symlinks, and invalid manifests use directory identity", async () => {
  const state = await tempDir("plugin-links-");
  const directory = await writePlugin(join(state, "plugins"));
  const outside = join(state, "outside.txt");
  await Deno.writeTextFile(outside, "secret");
  await Deno.mkdir(join(directory, "nested"));
  await Deno.symlink(outside, join(directory, "nested", "unused"));
  await assertRejects(() => pluginDigest(directory), TypeError, "symlinks");
  const catalog = new PluginCatalog(state, join(state, "missing-builtins"));
  assertEquals((await catalog.discover())[0].id, "example");
  assert((await catalog.discover())[0].error);
  await Deno.remove(join(directory, "nested", "unused"));
  await Deno.symlink(directory, join(state, "plugins", "alias"));
  const manifest = fixtureManifest("claimed");
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify(manifest),
  );
  const entries = await catalog.discover();
  assertEquals(entries.map((entry) => [entry.id, !!entry.error]), [[
    "alias",
    true,
  ], ["example", true]]);
  await assertRejects(
    () => pluginDigest(join(state, "plugins", "alias")),
    TypeError,
  );
});

test("override consent and private KV identities never inherit from built-ins", async () => {
  const state = await tempDir("plugin-trust-");
  const builtins = join(state, "builtins");
  await writePlugin(builtins);
  const directory = await writePlugin(join(state, "plugins"));
  const catalog = new PluginCatalog(state, builtins);
  let entries = await catalog.discover();
  assertEquals(
    entries.map((entry) => [entry.source, entry.enabled, entry.paused]),
    [
      ["builtin", true, false],
      ["user", false, false],
    ],
  );
  assert(entries[1].overridesBuiltin);
  await assertRejects(() => catalog.prepare(entries[1]), TypeError);
  assertEquals((await catalog.prepare(entries[0])).source, "builtin");
  const { digest } = await approveUserPlugin(directory, state);
  entries = await catalog.discover((source) =>
    source === "user" ? { enabled: true, approvedDigest: digest } : undefined
  );
  assert(entries[0].paused);
  assertEquals((await catalog.prepare(entries[1])).source, "user");
  await assertRejects(() => catalog.prepare(entries[0]), TypeError);
  await Deno.writeTextFile(join(directory, "extra.json"), "{}");
  entries = await catalog.discover((source) =>
    source === "user" ? { enabled: true, approvedDigest: digest } : undefined
  );
  assert(entries[1].approvalExpired);
  assert(!entries[0].paused);
  entries = await catalog.discover(() => ({ enabled: false }));
  assertEquals(entries.map((entry) => entry.enabled), [false, false]);
  // Verify staging cannot silently accept a modified content-addressed directory.
  await Deno.writeTextFile(join(directory, "extra.json"), '{"changed":true}');
  const approved = await approveUserPlugin(directory, state);
  await Deno.chmod(join(approved.installation.readRoot, "extra.json"), 0o644);
  await Deno.writeTextFile(
    join(approved.installation.readRoot, "extra.json"),
    "{}",
  );
  await assertRejects(
    () => prepareUserPlugin(directory, state, approved.digest),
    TypeError,
    "Staging digest",
  );
  assertEquals(
    parseJson(await Deno.readTextFile(join(directory, "extra.json"))),
    { changed: true },
  );
});
