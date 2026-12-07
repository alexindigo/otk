// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { fixture } from "../support/config.ts";
import { inboxBrowserFixture } from "../support/inbox-browser.ts";
import { test } from "../support/resources.ts";

test("inbox fixture keeps its built HTML and chunks through reload", async () => {
  const root = await fixture();
  const build = join(root, "prepared");
  await Deno.mkdir(join(build, "assets"), { recursive: true });
  await Deno.writeTextFile(
    join(build, "index.html"),
    '<html><head><title>Panel fixture</title><script type="module" src="./assets/panel.js"></script></head></html>',
  );
  await Deno.writeTextFile(join(build, "assets/panel.js"), "export {};");
  const { url } = await inboxBrowserFixture(root, [], {}, build);
  const document = url + "/";
  const chunk = url + "/assets/panel.js";
  const html = await (await fetch(document)).text();
  assertStringIncludes(html, "<title>Panel fixture</title>");
  assertEquals(await (await fetch(chunk)).text(), "export {};");

  // Retire the prepared build while the fixture still owns this origin.
  await Deno.rename(build, join(root, "retired"));
  assertEquals(await (await fetch(document)).text(), html);
  const reloadedChunk = await fetch(chunk);
  assertEquals(reloadedChunk.status, 200);
  assertEquals(await reloadedChunk.text(), "export {};");
});
