// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  activePlugin,
  pluginAssetMime,
  pluginAssetPath,
  PluginAssetsHttp,
} from "../../../core/plugins/assets.ts";
import {
  approveUserPlugin,
  PluginCatalog,
} from "../../../core/plugins/catalog.ts";
import { fixtureManifest, writePlugin } from "./fixtures.ts";
import { tempDir, test } from "../../support/resources.ts";

Deno.test("asset paths and MIME types are contained and explicit", () => {
  for (
    const path of [
      "../x",
      "/x",
      "a/../x",
      "a\\x",
      "a\0",
      "%2e",
      "a//x",
      "./x",
      "a:x",
      "a?x",
      "a#x",
      "",
    ]
  ) {
    assertEquals(pluginAssetPath(path), false, path);
  }
  assert(pluginAssetPath("ui/assets/module.mjs"));
  for (
    const [path, mime] of [
      ["a.js", "text/javascript; charset=utf-8"],
      ["a.mjs", "text/javascript; charset=utf-8"],
      ["a.css", "text/css; charset=utf-8"],
      ["a.svg", "image/svg+xml"],
      ["a.json", "application/json"],
      ["a.png", "image/png"],
      ["a.jpg", "image/jpeg"],
      ["a.webp", "image/webp"],
      ["a.gif", "image/gif"],
      ["a.woff2", "font/woff2"],
      ["a.bin", "application/octet-stream"],
    ]
  ) {
    assertEquals(pluginAssetMime(path), mime);
  }
});
test("versioned assets serve approved bytes only and fence disabled, stale and symlink installations", async () => {
  const root = await tempDir("plugin-assets-"), builtin = join(root, "builtin");
  for (const parent of [builtin, join(root, "plugins")]) {
    const directory = await writePlugin(parent);
    await Deno.writeTextFile(
      join(directory, "manifest.json"),
      JSON.stringify({
        ...fixtureManifest(),
        runtime: { server: "service.js", client: "ui/client.mjs" },
      }),
    );
    await Deno.mkdir(join(directory, "ui"));
    await Deno.writeTextFile(
      join(directory, "ui/client.mjs"),
      "export const version = 1;",
    );
    await Deno.writeTextFile(
      join(directory, "ui/panel.css"),
      "p { color: inherit; }",
    );
  }
  const catalog = new PluginCatalog(root, builtin);
  let entries = await catalog.discover();
  const handler = new PluginAssetsHttp({
    entries: () => entries,
    prepare: (entry) => catalog.prepare(entry),
  });
  const url = (
    source = "builtin",
    path = "ui/client.mjs",
    digest = entries.find((e) => e.source === source)?.digest,
  ) => `http://test/api/plugins/${source}/example/${digest}/${path}`;
  let response = await handler.response(new Request(url()));
  assertEquals(response.status, 200);
  assertEquals(await response.text(), "export const version = 1;");
  assertEquals(
    response.headers.get("Cache-Control"),
    "private, max-age=31536000, immutable",
  );
  assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");
  assertEquals(
    response.headers.get("Content-Type"),
    "text/javascript; charset=utf-8",
  );
  for (
    const path of [
      "manifest.json",
      "service.js",
      "missing.js",
      "%2e%2e%2fservice.js",
      "ui/%2fclient.mjs",
      "ui/%5cclient.mjs",
      "ui/%00",
      "%ZZ",
    ]
  ) {
    assertEquals(
      (await handler.response(new Request(url("builtin", path)))).status,
      404,
      path,
    );
  }
  assertEquals(
    (await handler.response(
      new Request(url("builtin", "ui/client.mjs", "0".repeat(64))),
    )).status,
    404,
  );
  assertEquals(
    (await handler.response(new Request(url(), { method: "POST" }))).status,
    404,
  );
  assertEquals((await handler.response(new Request(url("user")))).status, 404);
  const { digest } = await approveUserPlugin(
    join(root, "plugins/example"),
    root,
  );
  entries = await catalog.discover((source) =>
    source === "user" ? { enabled: true, approvedDigest: digest } : undefined
  );
  assertEquals(activePlugin(entries[0]), false);
  assertEquals((await handler.response(new Request(url()))).status, 404);
  response = await handler.response(new Request(url("user")));
  assertEquals(response.status, 200);
  // Live edits do not change bytes in the approved installation.
  await Deno.writeTextFile(
    join(root, "plugins/example/ui/client.mjs"),
    "substituted",
  );
  assertEquals(
    await (await handler.response(new Request(url("user")))).text(),
    "export const version = 1;",
  );
  const staged = join(root, "plugin-staging/example", digest, "ui/client.mjs");
  await Deno.remove(staged);
  await Deno.symlink(join(root, "plugins/example/service.js"), staged);
  assertEquals((await handler.response(new Request(url("user")))).status, 404);
  entries.find((entry) => entry.source === "user")!.enabled = false;
  assertEquals((await handler.response(new Request(url("user")))).status, 404);
  entries.find((entry) => entry.source === "user")!.enabled = true;
  entries.find((entry) => entry.source === "user")!.approvalExpired = true;
  assertEquals((await handler.response(new Request(url("user")))).status, 404);
});
test("assets discard a preparation that completes after disable", async () => {
  const root = await tempDir("assets-disable-"),
    builtin = join(root, "builtin");
  const directory = await writePlugin(builtin);
  await Deno.writeTextFile(join(directory, "unused.txt"), "verified asset");
  const catalog = new PluginCatalog(root, builtin),
    entries = await catalog.discover();
  const ready = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const url = `http://test/api/plugins/builtin/example/${
    entries[0].digest
  }/unused.txt`;
  const active = await new PluginAssetsHttp({
    entries: () => entries,
    prepare: (entry) => catalog.prepare(entry),
  }).response(new Request(url));
  assertEquals(active.status, 200);
  assertEquals(await active.text(), "verified asset");
  const handler = new PluginAssetsHttp({
    entries: () => entries,
    async prepare(entry) {
      const prepared = await catalog.prepare(entry);
      ready.resolve();
      await finish.promise;
      return prepared;
    },
  });
  const response = handler.response(
    new Request(url),
  );
  await ready.promise;
  entries[0].enabled = false;
  finish.resolve();
  assertEquals((await response).status, 404);
});
