// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { HarnessError, ReadAdmission } from "@otk/harness";
import { MAX_PREVIEW_TEXT_BYTES } from "@otk/protocol";
import { cfg } from "../../tests/unit/core/support.ts";
import { LocalFiles } from "./local-files.ts";
import {
  htmlViewPolicy,
  LocalFileHttp,
  matchesIfNoneMatch,
} from "./local-file-http.ts";
import { InlineImages } from "./inline-images.ts";

const limits = { maxbytes: 1024, maxpixels: 1000 };
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);

Deno.test("If-None-Match matches wildcard, validator lists and weak tags without splitting quoted commas", () => {
  const cases: [string | null, string, boolean][] = [
    [null, '"current"', false],
    ["", '"current"', false],
    [" \t ", '"current"', false],
    ["*", '"current"', true],
    [" \t* \t", '"current"', true],
    ['"current"', '"current"', true],
    ['"other"', '"current"', false],
    ['"CURRENT"', '"current"', false],
    ['"other", "current", "last"', '"current"', true],
    ['"other", "last"', '"current"', false],
    ['W/"current"', '"current"', true],
    ['"current"', 'W/"current"', true],
    ['W/"current"', 'W/"current"', true],
    ['"other",\tW/"current" ', '"current"', true],
    ['"other", W/"current,revision", "last"', '"current,revision"', true],
    ['"current,revision"', '"current"', false],
    ['"current,revision"', '"revision"', false],
    ['W/"a,b", "last"', 'W/"a,b"', true],
    ['""', 'W/""', true],
    [', , "current",,', '"current"', true],
    ['"a\\b"', 'W/"a\\b"', true],
    ['"current", broken', '"current"', false],
    ['"current" "other"', '"current"', false],
    ['"unterminated', '"unterminated"', false],
    ['w/"current"', '"current"', false],
    ['W/ "current"', '"current"', false],
    ['*, "current"', '"current"', false],
    ['"current"', "current", false],
  ];
  for (const [header, etag, expected] of cases) {
    assertEquals(matchesIfNoneMatch(header, etag), expected, String(header));
  }
});

async function fixture(
  run: (f: {
    work: string;
    root: string;
    get(
      path: string,
      headers?: HeadersInit,
      session?: string,
      raw?: boolean,
    ): Promise<Response>;
    service: LocalFileHttp;
    advanceTime(ms: number): void;
    removeSession(): void;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  const work = join(root, "work");
  await Deno.mkdir(work);
  await Deno.mkdir(join(root, "Documents"));
  await Deno.mkdir(join(root, "Projects"));
  const files = new LocalFiles({
    home: root,
    deny: [],
    roots: {
      roots: () => [work, join(root, "Documents"), join(root, "Projects")],
    },
  });
  let now = 0, removed = false;
  const service = new LocalFileHttp({
    files,
    limits,
    reads: new ReadAdmission(undefined, 1),
    now: () => now,
    directory(id) {
      if (id !== "tstv1-fixture" || removed) {
        throw new HarnessError("session", "Missing");
      }
      return Promise.resolve(work);
    },
  });
  try {
    await run({
      root,
      work,
      service,
      advanceTime: (ms) => now += ms,
      removeSession: () => removed = true,
      get: (path, headers, session = "tstv1-fixture", raw = false) =>
        service.response(
          new Request(
            "http://localhost/api/local-file?" +
              new URLSearchParams({
                session,
                path,
                ...(raw ? { raw: "1" } : {}),
              }),
            { headers },
          ),
          cfg(),
        ),
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("local file HTTP serves images, PDF and UTF-8 data with safe headers and conditional reads", () =>
  fixture(async ({ work, get }) => {
    const examples: [string, Uint8Array, string][] = [
      ["pixel", png, "image/png"],
      [
        "drawing.svg",
        new TextEncoder().encode(
          '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
        ),
        "image/svg+xml",
      ],
      [
        "file.pdf",
        new TextEncoder().encode("%PDF-1.7\n\0binary\n%%EOF"),
        "application/pdf",
      ],
      ...["notes.txt", "plan.md", "code.ts", "page.html"].map((
        path,
      ): [string, Uint8Array, string] => [
        path,
        new TextEncoder().encode(
          "<script>alert('data only')</script>\nHello UTF-8: caf\u00e9",
        ),
        "text/plain; charset=utf-8",
      ]),
    ];
    for (const [path, bytes, mime] of examples) {
      await Deno.writeFile(join(work, path), bytes);
      const response = await get(path, undefined, undefined, true);
      assertEquals(response.status, 200, path);
      assertEquals(response.headers.get("Content-Type"), mime);
      assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");
      assertEquals(response.headers.get("Cache-Control"), "private, no-cache");
      assertEquals(
        response.headers.get("Content-Disposition"),
        "inline; filename*=UTF-8''" + path,
      );
      assertEquals(
        response.headers.get("Content-Security-Policy"),
        mime === "application/pdf"
          ? "default-src 'none'"
          : "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
      assertEquals(await response.bytes(), bytes);
      const etag = response.headers.get("ETag")!;
      assert(etag);
      for (
        const validator of [etag, "*", `"unrelated", ${etag}`, `W/${etag}`]
      ) {
        const cached = await get(
          path,
          { "If-None-Match": validator },
          undefined,
          true,
        );
        assertEquals(cached.status, 304, validator);
        assertEquals(cached.headers.get("ETag"), etag);
        assertEquals(await cached.text(), "");
      }
      await Deno.writeTextFile(join(work, path), "new bytes");
      const changed = await get(
        path,
        { "If-None-Match": etag },
        undefined,
        true,
      );
      assertEquals(changed.status, 200);
      assert(changed.headers.get("ETag") !== etag);
      await changed.body?.cancel();
    }
  }));

Deno.test("local file HTTP rejects traversal, symlink escapes, credentials, absent sessions, binary and oversize files", () =>
  fixture(async ({ root, work, get, service }) => {
    await Deno.writeTextFile(join(root, "outside"), "outside");
    await Deno.symlink(join(root, "outside"), join(work, "escape"));
    await Deno.symlink(join(work, "file.txt"), join(root, "inbound"));
    await Deno.writeTextFile(join(work, "file.txt"), "allowed");
    await Deno.writeTextFile(join(work, ".envrc"), "private");
    await Deno.writeFile(join(work, "binary.pdf"), new Uint8Array([0, 1, 2]));
    await Deno.writeFile(
      join(work, "invalid-utf8"),
      new Uint8Array([0xff, 0xfe]),
    );
    await Deno.writeFile(
      join(work, "large.txt"),
      new Uint8Array(MAX_PREVIEW_TEXT_BYTES + 1).fill(65),
    );
    await Deno.writeFile(
      join(work, "large.png"),
      new Uint8Array(1025).map((_, i) => png[i] ?? 0),
    );
    const pdf = new Uint8Array(25 * 1024 * 1024 + 1);
    pdf.set(new TextEncoder().encode("%PDF-"));
    await Deno.writeFile(join(work, "large.pdf"), pdf);
    for (
      const [path, status] of [
        ["../outside", 403],
        ["../inbound", 403],
        ["escape", 403],
        [".envrc", 403],
        ["missing", 404],
        [".", 404],
        ["binary.pdf", 415],
        ["invalid-utf8", 415],
        ["large.txt", 413],
        ["large.png", 413],
        ["large.pdf", 413],
      ] as const
    ) {
      const response = await get(path);
      assertEquals(response.status, status, path);
      assert(!(await response.text()).includes(root));
    }
    assertEquals((await get("file.txt", {}, "tstv1-missing")).status, 404);
    for (
      const query of [
        "",
        "session=tstv1-fixture",
        "session=invalid&path=file.txt",
        "session=tstv1-fixture&path=a&path=b",
        "session=tstv1-fixture&path=%00",
        "session=tstv1-fixture&path=file.txt&raw=0",
        "session=tstv1-fixture&path=file.txt&raw=1&raw=1",
        "session=tstv1-fixture&path=file.txt&extra=1",
      ]
    ) {
      assertEquals(
        (await service.response(
          new Request("http://localhost/api/local-file?" + query),
          cfg(),
        )).status,
        400,
      );
    }
    assertEquals(
      (await get("file.txt", { Origin: "https://other.invalid" })).status,
      403,
    );
  }));

Deno.test("HTML view redirects use encoded resolved paths and serve sandboxed HTML and web assets", () =>
  fixture(async ({ root, work, get, service }) => {
    const html =
      '<base href="./"><svg width="1" height="1"></svg><h1>Preview</h1>' +
      [
        "page.htm",
        "style.css",
        "app.js",
        "app.mjs",
        "data.json",
        "font.woff2",
        "font.woff",
        "font.ttf",
        "font.otf",
        "pixel.png",
        "file.pdf",
        "notes.txt",
      ].map((href) => `<link rel="preload" href="${href}">`).join("");
    await Deno.writeTextFile(join(work, "mock #%.HTML"), html);
    const redirect = await get("mock #%.HTML");
    assertEquals(redirect.status, 302);
    const location = redirect.headers.get("Location")!;
    const url = new URL(location);
    assert(url.pathname.endsWith("/mock%20%23%25.HTML"));
    assert(!url.search);
    const htmlResponse = await service.viewResponse(new Request(location));
    assertEquals(htmlResponse.status, 200);
    assertEquals(
      htmlResponse.headers.get("Content-Type"),
      "text/html; charset=utf-8",
    );
    assertEquals(
      htmlResponse.headers.get("Content-Security-Policy"),
      htmlViewPolicy(location),
    );
    assertEquals(
      htmlResponse.headers.get("Cross-Origin-Resource-Policy"),
      "cross-origin",
    );
    assertEquals(htmlResponse.headers.get("Referrer-Policy"), "no-referrer");
    assertEquals(await htmlResponse.text(), html);
    const raw = await get("mock #%.HTML", undefined, undefined, true);
    assertEquals(raw.headers.get("Content-Type"), "text/plain; charset=utf-8");
    assertEquals(await raw.text(), html);
    const examples: [string, string | Uint8Array, string][] = [
      ["page.htm", "<h1>HTM</h1>", "text/html; charset=utf-8"],
      ["style.css", "h1 { color: red; }", "text/css; charset=utf-8"],
      ["app.js", "window.loaded=true;", "text/javascript; charset=utf-8"],
      ["app.mjs", "export const ready=true;", "text/javascript; charset=utf-8"],
      ["data.json", '{"ready":true}', "application/json; charset=utf-8"],
      ["font.woff2", new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0]), "font/woff2"],
      ["font.woff", new Uint8Array([0x77, 0x4f, 0x46, 0x46, 0]), "font/woff"],
      ["font.ttf", new Uint8Array([0, 1, 0, 0, 0]), "font/ttf"],
      ["font.otf", new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 0]), "font/otf"],
      ["pixel.png", png, "image/png"],
      ["file.pdf", "%PDF-1.7\n\0binary", "application/pdf"],
      ["notes.txt", "plain text", "text/plain; charset=utf-8"],
    ];
    for (const [name, contents, mime] of examples) {
      const bytes = typeof contents === "string"
        ? new TextEncoder().encode(contents)
        : contents;
      await Deno.writeFile(join(work, name), bytes);
      const request = new Request(new URL(name, location), {
        headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" },
      });
      const response = await service.viewResponse(request);
      assertEquals(response.status, 200, name);
      assertEquals(response.headers.get("Content-Type"), mime, name);
      assertEquals(
        response.headers.get("Cross-Origin-Resource-Policy"),
        "cross-origin",
      );
      assertEquals(response.headers.get("Access-Control-Allow-Origin"), null);
      assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");
      assertEquals(response.headers.get("Cache-Control"), "private, no-cache");
      assertEquals(await response.bytes(), bytes);
      const cached = await service.viewResponse(
        new Request(request, {
          headers: { "If-None-Match": response.headers.get("ETag")! },
        }),
      );
      assertEquals(cached.status, 304);
      assertEquals(
        cached.headers.get("Cross-Origin-Resource-Policy"),
        "cross-origin",
      );
    }
    const documents = join(root, "Documents/communico/notes/admin-wave1");
    const project = join(root, "Projects/communico/web");
    await Deno.mkdir(documents, { recursive: true });
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(
      join(documents, "index.html"),
      '<base href="../../../../Projects/communico/"><link rel="stylesheet" href="web/tokens.css">',
    );
    const cssText =
      '@import "theme.css"; h1 { color: red; background: url("./pixel.png") }';
    await Deno.writeTextFile(join(project, "tokens.css"), cssText);
    await Deno.writeTextFile(
      join(project, "theme.css"),
      '@import url("tokens.css"); @font-face { src: url("./font.woff2") }',
    );
    await Deno.writeFile(join(project, "pixel.png"), png);
    await Deno.writeFile(
      join(project, "font.woff2"),
      new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0]),
    );
    const documentView = (await get(join(documents, "index.html"))).headers.get(
      "Location",
    )!;
    const base = new URL("../../../../Projects/communico/", documentView);
    const stylesheet = await service.viewResponse(
      new Request(new URL("web/tokens.css", base)),
    );
    assertEquals(stylesheet.status, 200);
    assertEquals(
      stylesheet.headers.get("Content-Type"),
      "text/css; charset=utf-8",
    );
    assertEquals(await stylesheet.text(), cssText);
    for (const path of ["theme.css", "pixel.png", "font.woff2"]) {
      const asset = await service.viewResponse(
        new Request(new URL("web/" + path, base)),
      );
      assertEquals(asset.status, 200, path);
      await asset.body?.cancel();
    }
    const normalized = await service.viewResponse(
      new Request(
        new URL("web/%2e%2e%2fweb%2ftokens.css", base),
      ),
    );
    assertEquals(normalized.status, 200);
    await normalized.body?.cancel();
  }));

Deno.test("HTML view capabilities expire, are bounded, revalidate sessions and share all file deny boundaries", () =>
  fixture(async ({ root, work, get, service, advanceTime, removeSession }) => {
    await Deno.writeTextFile(
      join(work, "page.html"),
      '<link href=".envrc"><link href="escape.css"><link href="../outside.css"><img src="fake.png"><script src="missing"></script>',
    );
    await Deno.writeTextFile(join(work, ".envrc"), "private");
    await Deno.writeTextFile(join(root, "outside.css"), "private");
    await Deno.symlink(join(root, "outside.css"), join(work, "escape.css"));
    await Deno.writeFile(join(work, "fake.png"), new Uint8Array([0, 0xff]));
    const location = (await get("page.html")).headers.get("Location")!;
    const view = (path: string) =>
      service.viewResponse(new Request(new URL(path, location)));
    for (
      const [path, status] of [
        [".envrc", 403],
        ["escape.css", 403],
        ["../outside.css", 403],
        ["fake.png", 415],
        ["missing", 404],
        ["customer-notes.txt", 403],
        ["bad%00.css", 400],
      ] as const
    ) {
      const response = await view(path);
      assertEquals(response.status, status, path);
      assert(!(await response.text()).includes(root));
    }
    assertEquals(
      (await service.viewResponse(
        new Request(
          location.replace(/local-file-view\/[^/]+/, "local-file-view/invalid"),
        ),
      )).status,
      404,
    );
    assertEquals(
      (await service.viewResponse(new Request(location, { method: "POST" })))
        .status,
      405,
    );
    advanceTime(LocalFileHttp.viewTTL);
    assertEquals(
      (await service.viewResponse(new Request(location))).status,
      404,
    );
    const first = (await get("page.html")).headers.get("Location")!;
    let last = first;
    for (let i = 0; i < LocalFileHttp.maxViews; i++) {
      last = (await get("page.html")).headers.get("Location")!;
    }
    assertEquals((await service.viewResponse(new Request(first))).status, 404);
    const active = await service.viewResponse(new Request(last));
    assertEquals(active.status, 200);
    await active.body?.cancel();
    removeSession();
    assertEquals((await service.viewResponse(new Request(last))).status, 404);
  }));

Deno.test("local-file and inline-image reads share bounded FIFO admission and abort queued reads", async () => {
  const reads = new ReadAdmission(undefined, 1);
  const issued: string[] = [];
  let finish!: () => void;
  const image = new InlineImages({
    reads,
    limits,
    concurrency: 1,
    directory: () => Promise.resolve("/work"),
    files: {
      imageFacts: () => Promise.resolve([]),
      async imageBytes() {
        issued.push("image");
        await new Promise<void>((resolve) => finish = resolve);
        return {
          fact: { path: "first", status: "unavailable", reason: "missing" },
        };
      },
    },
  });
  const local = new LocalFileHttp({
    reads,
    limits,
    directory: () => Promise.resolve("/work"),
    files: {
      fileBytes(_directory, path) {
        issued.push(path);
        return Promise.resolve({ reason: "missing" });
      },
    },
  });
  const request = (path: string, signal?: AbortSignal) =>
    new Request(
      "http://localhost/api/local-file?session=tstv1-fixture&path=" + path,
      { signal },
    );
  const first = image.response(request("first"), cfg());
  const cancel = new AbortController();
  const second = local.response(request("cancelled", cancel.signal), cfg());
  const dismissed = assertRejects(() => second, DOMException, "aborted");
  const third = local.response(request("last"), cfg());
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assertEquals(issued, ["image"]);
  cancel.abort();
  await dismissed;
  finish();
  await first;
  await third;
  assertEquals(issued, ["image", "last"]);
});

Deno.test("HTML view refuses undeclared readable siblings before any file read", async () => {
  const issued: string[] = [];
  const service = new LocalFileHttp({
    limits,
    reads: new ReadAdmission(undefined, 1),
    directory: () => Promise.resolve("/work"),
    files: {
      fileBytes(_directory, path) {
        issued.push(path);
        return Promise.resolve({
          name: "page.html",
          resolved: "/work/page.html",
          mime: "text/plain; charset=utf-8",
          bytes: new TextEncoder().encode("<h1>Preview</h1>"),
          etag: '"fixture"',
        });
      },
    },
  });
  const redirect = await service.response(
    new Request(
      "http://localhost/api/local-file?session=tstv1-fixture&path=page.html",
    ),
    cfg(),
  );
  const response = await service.viewResponse(
    new Request(
      new URL("customer-notes.txt", redirect.headers.get("Location")!),
    ),
  );
  assertEquals(response.status, 403);
  assertEquals(await response.json(), { code: "file-outside" });
  assertEquals(issued, ["page.html"]);
});

Deno.test("HTML view policy limits resources to the token prefix and blocks connections and forms", () => {
  const prefix = "https://localhost:8443/api/local-file-view/test-token/";
  assertEquals(
    htmlViewPolicy(prefix + "work/page.html"),
    `sandbox allow-scripts; default-src 'none'; connect-src 'none'; form-action 'none'; style-src 'unsafe-inline' ${prefix}; img-src data: blob: ${prefix}; font-src data: ${prefix}; script-src 'unsafe-inline' ${prefix}`,
  );
});
