// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  collectCssViewPaths,
  collectHtmlViewPaths,
} from "./html-view-paths.ts";

Deno.test("HTML dependencies resolve the first base, encoded paths and declared resource attributes", () => {
  const path = "/home/user/Documents/communico/notes/admin-wave1/index.html";
  const html = `
    <base href="../../../../Projects/communico/">
    <base href="ignored/">
    <LINK HREF='web/tokens.css' rel="stylesheet">
    <script src="web/preview.js">const text = '<img src="not-declared.png">';</script>
    <img src=web/pixel%20one.png?version=2#drawing>
    <source src="web/clip.webm"><video src="web/movie.webm" poster="web/poster.png"></video>
    <audio src="web/audio.ogg"></audio>
    <style>@import "web/theme.css"; body { background: url('web/pixel&amp;two.png') }</style>
    <img src="web/a&#32;b.png"><img src="web/c&#x20;d.png">
    <!-- <link href="not-declared.css"> -->
    <textarea><img src="not-declared-textarea.png"></textarea>
    <template><link href="not-declared-template.css"></template>
    <a href="customer-notes.txt">Not a resource</a>
  `;
  assertEquals(
    [...collectHtmlViewPaths(html, path)].sort(),
    [
      path,
      ...[
        "tokens.css",
        "preview.js",
        "pixel one.png",
        "clip.webm",
        "movie.webm",
        "poster.png",
        "audio.ogg",
        "theme.css",
        "pixel&amp;two.png",
        "a b.png",
        "c d.png",
      ].map((name) => "/home/user/Projects/communico/web/" + name),
    ].sort(),
  );
});

Deno.test("HTML paths omit remote URLs, fragment-only references and nonlocal bases", () => {
  const path = "/work/page.html";
  const excluded = [
    "https://external.invalid/a.css",
    "http://external.invalid/a.css",
    "//external.invalid/a.css",
    "data:text/css,h1{}",
    "blob:opaque",
    "#drawing",
    "mailto:a@example.test",
    "javascript:void(0)",
    "file:///etc/passwd",
    "bad%00.css",
  ];
  assertEquals(
    [...collectHtmlViewPaths(
      excluded.map((href) => `<link href="${href}">`).join(""),
      path,
    )],
    [path],
  );
  assertEquals(
    [...collectHtmlViewPaths(
      '<base href="https://external.invalid/"><img src="pixel.png">',
      path,
    )],
    [path],
  );
  assertEquals(
    [...collectHtmlViewPaths('<base href=""><img src="./pixel.png">', path)],
    [path, "/work/pixel.png"],
  );
});

Deno.test("CSS paths include import strings and escaped URLs but exclude comments, ordinary strings and remote URLs", () => {
  assertEquals(
    [...collectCssViewPaths(
      `
    @import "theme.css" screen;
    @import url("../shared/reset.css");
    /* url("not-declared.png") */
    .pixel { background: url("./pixel one.png?v=2#drawing"); content: "url(not-a-url)"; }
    @font-face { src: url("./font.woff2") format("woff2"); }
    .escaped { background: url("./pixel\\20 two.png"); }
    .remote { background: url("https://external.invalid/pixel.png"); }
    .data { background: url(data:image/png;base64,AA); }
  `,
      "/work/web/tokens.css",
    )].sort(),
    [
      "/work/web/theme.css",
      "/work/shared/reset.css",
      "/work/web/pixel one.png",
      "/work/web/font.woff2",
      "/work/web/pixel two.png",
    ].sort(),
  );
});
