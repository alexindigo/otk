// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  pluginModuleLoader,
  rebasePluginCssUrls,
} from "./plugin-module-loader.ts";

const stylesheet =
  "https://sidecar.test/prefix/api/plugins/user/example/digest/styles/panel.css";
Deno.test("malformed CSS URLs do not reject the stylesheet", () => {
  const css = 'a { mask: url("http://["); color: red; }';
  assertEquals(rebasePluginCssUrls(css, stylesheet), css);
});
Deno.test("plugin CSS rebases quoted and unquoted relative assets beside the stylesheet", () => {
  assertEquals(
    rebasePluginCssUrls(
      `a { mask: url("./ticket.svg"); background: url(../img/bg.png); cursor: url( './pointer.svg' ), auto; }`,
      stylesheet,
    ),
    `a { mask: url("https://sidecar.test/prefix/api/plugins/user/example/digest/styles/ticket.svg"); background: url("https://sidecar.test/prefix/api/plugins/user/example/digest/img/bg.png"); cursor: url("https://sidecar.test/prefix/api/plugins/user/example/digest/styles/pointer.svg"), auto; }`,
  );
});
Deno.test("plugin CSS leaves absolute, data, blob, fragment and root-relative URLs unchanged", () => {
  const css =
    `a { a: url("data:image/svg+xml,<svg>(x)</svg>"); b: url(#paint); c: url(https://other.test/x.png); d: url('http://other.test/x.png'); e: url(blob:https://other.test/id); f: url(/root.png); g: url(//cdn.test/x.png); h: url(); }`;
  assertEquals(rebasePluginCssUrls(css, stylesheet), css);
});
Deno.test("plugin CSS ignores URL-shaped text in comments and ordinary strings", () => {
  const css =
    `/* url(./comment.svg) */ a { content: "url(./text.svg)"; mask: URL(./real.svg); }`;
  assertEquals(
    rebasePluginCssUrls(css, stylesheet),
    `/* url(./comment.svg) */ a { content: "url(./text.svg)"; mask: url("https://sidecar.test/prefix/api/plugins/user/example/digest/styles/real.svg"); }`,
  );
});
Deno.test("stylesheet loading includes credentials and returns rebased CSS", async () => {
  const previous = globalThis.fetch;
  let credentials: RequestCredentials | undefined;
  globalThis.fetch = (_input, options) => {
    credentials = options?.credentials;
    return Promise.resolve(new Response('a { mask: url("./ticket.svg"); }'));
  };
  try {
    assertEquals(
      await pluginModuleLoader.loadStyle(stylesheet),
      'a { mask: url("https://sidecar.test/prefix/api/plugins/user/example/digest/styles/ticket.svg"); }',
    );
    assertEquals(credentials, "include");
  } finally {
    globalThis.fetch = previous;
  }
});
