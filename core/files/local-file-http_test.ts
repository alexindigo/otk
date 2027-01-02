// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { HarnessError, ReadAdmission } from "@otk/harness";
import { MAX_LOCAL_FILE_BYTES, MAX_PREVIEW_TEXT_BYTES } from "@otk/protocol";
import { cfg } from "../../tests/unit/core/support.ts";
import { LocalFiles } from "./local-files.ts";
import { LocalFileHttp, matchesIfNoneMatch } from "./local-file-http.ts";
import { InlineImages } from "./inline-images.ts";
import type { FileRendererPort } from "./local-file-http.ts";

const limits = { maxbytes: 1024, maxpixels: 1000 };

Deno.test("rendered file shells release admission, preserve logical paths, inert payloads and raw validators", async () => {
  const root = await Deno.makeTempDir();
  const reads = new ReadAdmission(undefined, 1);
  const renderer = {
    source: "builtin" as const,
    pluginId: "markdown-renderer",
    rendererId: "markdown",
    label: "Markdown",
    supportsLineHighlight: true,
    maxRenderBytes: 2 * 1024 * 1024,
  };
  let outcome: Awaited<ReturnType<FileRendererPort["render"]>> = {
    kind: "rendered",
    renderer,
    html: "<h1>Rendered</h1></script><script>bad()</script>",
  };
  let rendered = 0;
  await Deno.writeTextFile(
    join(root, "preview.html"),
    '<html><head><script src="./assets/preview.js"></script></head><body></body></html>',
  );
  const service = new LocalFileHttp({
    reads,
    limits,
    staticRoot: root,
    theme: () => ({ theme: "otk-dark" }),
    directory: () => Promise.resolve("/logical/work"),
    files: {
      fileBytes: () =>
        Promise.resolve({
          bytes: new TextEncoder().encode("# Raw"),
          mime: "text/plain; charset=utf-8",
          name: "plan.md",
          resolved: "/private/home/plan.md",
          logicalPath: "/logical/work/link/plan.md",
          etag: '"hash"',
        }),
    },
    renderer: {
      match: () => renderer,
      async render() {
        const release = await reads.acquire(
          new AbortController().signal,
          true,
          undefined,
          "interactive",
        );
        release();
        rendered++;
        return outcome;
      },
    },
  });
  try {
    const query = await service.response(
      new Request(
        "http://test/sidecars/box/api/local-file?session=tstv1-fixture&path=link%2Fplan.md",
      ),
    );
    assertEquals(query.status, 302);
    assertEquals(
      query.headers.get("location"),
      "http://test/sidecars/box/api/local-file/tstv1-fixture/logical/work/link/plan.md",
    );
    assertEquals(rendered, 0);
    const url = query.headers.get("location")!;
    const response = await service.pathResponse(
      new Request(url, { headers: { "If-None-Match": '"hash"' } }),
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("cache-control"), "private, no-store");
    assertEquals(response.headers.get("etag"), null);
    const text = await response.text();
    assert(text.includes("\\u003c/script>"));
    assert(text.includes("../../../../../../assets/preview.js"));
    assert(!text.includes("<base"));
    for (const suffix of ["?raw=1", "?download=1"]) {
      const raw = await service.pathResponse(new Request(url + suffix));
      assertEquals(raw.headers.get("etag"), '"hash"');
      assertEquals(await raw.text(), "# Raw");
      const cached = await service.pathResponse(
        new Request(url + suffix, { headers: { "If-None-Match": '"hash"' } }),
      );
      assertEquals(cached.status, 304);
    }
    for (
      const next of [{ kind: "error", reason: "Unavailable" }, {
        kind: "too-large",
        maxBytes: renderer.maxRenderBytes,
      }] as const
    ) {
      outcome = next;
      const response = await service.pathResponse(new Request(url));
      assertEquals(response.status, 200);
      assertEquals(
        response.headers.get("content-type"),
        "text/html; charset=utf-8",
      );
      assert((await response.text()).includes("sourceFallback"));
    }
    outcome = { kind: "abstain" };
    const raw = await service.pathResponse(new Request(url));
    assertEquals(raw.headers.get("etag"), '"hash"');
    assertEquals(await raw.text(), "# Raw");
    for (const suffix of ["?raw=2", "?raw=1&raw=1", "?download=0"]) {
      assertEquals(
        (await service.pathResponse(new Request(url + suffix))).status,
        400,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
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
    files: LocalFiles;
    get(path: string, raw?: boolean): Promise<Response>;
    service: LocalFileHttp;
    removeSession(): void;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  const work = join(root, "work");
  for (const path of [work, join(root, "Documents"), join(root, "Projects")]) {
    await Deno.mkdir(path);
  }
  const files = new LocalFiles({
    home: root,
    deny: [],
    roots: {
      roots: () => [work, join(root, "Documents"), join(root, "Projects")],
      enabled: () => true,
    },
  });
  let removed = false;
  const service = new LocalFileHttp({
    files,
    limits,
    reads: new ReadAdmission(undefined, 1),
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
      files,
      service,
      removeSession: () => removed = true,
      get: (path, raw = false) =>
        service.response(
          new Request(
            "http://localhost/api/local-file?" + new URLSearchParams({
              session: "tstv1-fixture",
              path,
              ...(raw ? { raw: "1" } : {}),
            }),
          ),
        ),
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("local file HTTP serves exact bytes and MIME types without CSP, with conditional reads", () =>
  fixture(async ({ work, get, service }) => {
    const examples: [string, string | Uint8Array, string][] = [
      ["pixel.png", png, "image/png"],
      [
        "drawing.svg",
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
        "image/svg+xml",
      ],
      ["file.pdf", "%PDF-1.7\n\0binary\n%%EOF", "application/pdf"],
      [
        "page.html",
        "<script>window.loaded=true</script>",
        "text/html; charset=utf-8",
      ],
      ["page.htm", "<h1>HTM</h1>", "text/html; charset=utf-8"],
      ["style.css", "h1 { color: red; }", "text/css; charset=utf-8"],
      ["app.js", "window.loaded=true;", "text/javascript; charset=utf-8"],
      ["app.mjs", "export const ready=true;", "text/javascript; charset=utf-8"],
      ["data.json", '{"ready":true}', "application/json; charset=utf-8"],
      ["font.woff2", new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0]), "font/woff2"],
      ["font.woff", new Uint8Array([0x77, 0x4f, 0x46, 0x46, 0]), "font/woff"],
      ["font.ttf", new Uint8Array([0, 1, 0, 0, 0]), "font/ttf"],
      ["font.otf", new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 0]), "font/otf"],
      ...["notes.txt", "plan.md", "code.ts"].map((
        name,
      ): [string, string, string] => [
        name,
        "<script>text only</script>\nHello UTF-8: caf\u00e9",
        "text/plain; charset=utf-8",
      ]),
    ];
    for (const [name, content, mime] of examples) {
      const bytes = typeof content === "string"
        ? new TextEncoder().encode(content)
        : content;
      await Deno.writeFile(join(work, name), bytes);
      const query = await get(name);
      const response = query.status === 302
        ? await service.pathResponse(
          new Request(query.headers.get("Location")!),
        )
        : query;
      assertEquals(response.status, 200, name);
      assertEquals(response.headers.get("Content-Type"), mime, name);
      assertEquals(response.headers.get("Content-Security-Policy"), null);
      assertEquals(response.headers.get("Access-Control-Allow-Origin"), null);
      assertEquals(response.headers.get("X-Content-Type-Options"), "nosniff");
      assertEquals(response.headers.get("Cache-Control"), "private, no-cache");
      assertEquals(
        response.headers.get("Content-Disposition"),
        "inline; filename*=UTF-8''" + name,
      );
      assertEquals(await response.bytes(), bytes, name);
      const etag = response.headers.get("ETag")!;
      assert(etag);
      for (
        const validator of [etag, "*", `"unrelated", ${etag}`, `W/${etag}`]
      ) {
        const cached = await service.pathResponse(
          new Request(
            `http://localhost/api/local-file/tstv1-fixture${join(work, name)}`,
            { headers: { "If-None-Match": validator } },
          ),
        );
        assertEquals(cached.status, 304);
        assertEquals(cached.headers.get("ETag"), etag);
        assertEquals(await cached.text(), "");
      }
      const raw = await get(name, true);
      assertEquals(raw.status, 200);
      assertEquals(
        raw.headers.get("Content-Type"),
        "text/plain; charset=utf-8",
      );
      assertEquals(await raw.bytes(), bytes);
      await Deno.writeTextFile(join(work, name), "new bytes");
      const changed = await service.pathResponse(
        new Request(
          `http://localhost/api/local-file/tstv1-fixture${join(work, name)}`,
          { headers: { "If-None-Match": etag } },
        ),
      );
      assertEquals(changed.status, 200);
      assert(changed.headers.get("ETag") !== etag);
      await changed.body?.cancel();
    }
  }));

Deno.test("path-based HTML redirects preserve encoded resolved paths, base URLs and arbitrary sibling reads", () =>
  fixture(async ({ root, work, get, service, removeSession }) => {
    const documents = join(root, "Documents/communico/notes/admin-wave1");
    const project = join(root, "Projects/communico/web");
    await Deno.mkdir(documents, { recursive: true });
    await Deno.mkdir(project, { recursive: true });
    const html =
      '<base href="../../../../Projects/communico/"><link rel="stylesheet" href="web/tokens.css">';
    await Deno.writeTextFile(join(documents, "mock #%.HTML"), html);
    await Deno.writeTextFile(join(project, "tokens.css"), "h1 { color: red }");
    await Deno.writeTextFile(join(project, "data.json"), '{"ready":true}');
    const redirect = await get(join(documents, "mock #%.HTML"));
    assertEquals(redirect.status, 302);
    const location = redirect.headers.get("Location")!;
    assert(new URL(location).pathname.endsWith("/mock%20%23%25.HTML"));
    assert(location.includes("/api/local-file/tstv1-fixture/"));
    const response = await service.pathResponse(new Request(location));
    assertEquals(response.status, 200);
    assertEquals(await response.text(), html);
    const base = new URL("../../../../Projects/communico/", location);
    for (const path of ["tokens.css", "data.json"]) {
      const asset = await service.pathResponse(
        new Request(new URL("web/" + path + "?v=2", base)),
      );
      assertEquals(asset.status, 200);
      await asset.body?.cancel();
    }
    await Deno.writeTextFile(join(work, ".envrc"), "private");
    await Deno.writeTextFile(join(root, "outside.css"), "private");
    await Deno.symlink(join(root, "outside.css"), join(project, "escape.css"));
    for (
      const path of [
        new URL("web/escape.css", base),
        new URL(
          `http://localhost/api/local-file/tstv1-fixture${root}/outside.css`,
        ),
        new URL(`http://localhost/api/local-file/tstv1-fixture${work}/.envrc`),
      ]
    ) {
      assertEquals((await service.pathResponse(new Request(path))).status, 403);
    }
    assertEquals(
      (await service.pathResponse(new Request(location, { method: "POST" })))
        .status,
      405,
    );
    assertEquals(
      (await service.pathResponse(
        new Request(location.replace("tstv1-fixture", "bad")),
      )).status,
      400,
    );
    assertEquals(
      (await service.pathResponse(
        new Request(location.replace("tstv1-fixture", "tstv1-missing")),
      )).status,
      404,
    );
    assertEquals(
      (await service.pathResponse(
        new Request(location.replace(/[^/]+$/, "bad%00.css")),
      )).status,
      400,
    );
    removeSession();
    assertEquals(
      (await service.pathResponse(new Request(location))).status,
      404,
    );
  }));

Deno.test("HTTP serves 300 KB HTML and assets while RPC text stays truncated and files above 50 MB fail", () =>
  fixture(async ({ work, files, get, service }) => {
    const text = "a".repeat(300 * 1024);
    const html = "<!doctype html><h1>Large HTML</h1>" + text;
    await Deno.writeTextFile(join(work, "large.html"), html);
    const preview = await files.preview(work, "large.html");
    assert(preview.kind === "text" && preview.truncated);
    assert(preview.text.length <= MAX_PREVIEW_TEXT_BYTES);
    const redirect = await get("large.html");
    assertEquals(redirect.status, 302);
    const location = redirect.headers.get("Location")!;
    const response = await service.pathResponse(new Request(location));
    assertEquals(response.status, 200);
    assertEquals(await response.text(), html);
    for (
      const [name, content] of [
        ["large.txt", text],
        ["style.css", "/*" + text + "*/"],
        ["app.js", "/*" + text + "*/"],
        ["data.json", JSON.stringify(text)],
        [
          "font.woff2",
          new Uint8Array([
            0x77,
            0x4f,
            0x46,
            0x32,
            ...new Uint8Array(300 * 1024),
          ]),
        ],
      ] as const
    ) {
      const bytes = typeof content === "string"
        ? new TextEncoder().encode(content)
        : content;
      await Deno.writeFile(join(work, name), bytes);
      const asset = await get(name);
      assertEquals(asset.status, 200, name);
      assertEquals(await asset.bytes(), bytes);
    }
    const oversized = await Deno.open(join(work, "large.html"), {
      write: true,
    });
    await oversized.truncate(MAX_LOCAL_FILE_BYTES + 1);
    oversized.close();
    assertEquals((await get("large.html")).status, 413);
    assertEquals(
      (await service.pathResponse(new Request(location))).status,
      413,
    );
  }));

Deno.test("local file HTTP rejects traversal, symlink escapes, credentials, binary and oversize files", () =>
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
    const large = await Deno.open(join(work, "large.txt"), {
      create: true,
      write: true,
    });
    await large.truncate(MAX_LOCAL_FILE_BYTES + 1);
    large.close();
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
      ] as const
    ) {
      const response = await get(path);
      assertEquals(response.status, status, path);
      assert(!(await response.text()).includes(root));
    }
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
        "session=tstv1-fixture&path=file.txt&raw=1&query=lang%3Dja",
        "session=tstv1-fixture&path=file.txt&download=1&query=lang%3Dja",
        "session=tstv1-fixture&path=file.txt&query=",
        "session=tstv1-fixture&path=file.txt&query=a%3D1&query=b%3D2",
        "session=tstv1-fixture&path=file.txt&query=a%00b",
        "session=tstv1-fixture&path=file.txt&query=a%23b",
      ]
    ) {
      assertEquals(
        (await service.response(
          new Request(
            "http://localhost/api/local-file?" + query,
          ),
        )).status,
        400,
        query,
      );
    }
  }));

Deno.test("local HTML query forwarding preserves canonical symlink targets, relative assets, empty redirect hash, and ?raw=1 HTML", () =>
  fixture(async ({ work, service }) => {
    await Deno.mkdir(join(work, "real"), { recursive: true });
    await Deno.mkdir(join(work, "linked"), { recursive: true });
    const html =
      '<!doctype html><link rel="stylesheet" href="style.css"><h1>Linked</h1>';
    await Deno.writeTextFile(join(work, "real", "index.html"), html);
    await Deno.writeTextFile(
      join(work, "real", "style.css"),
      "h1 { color: rgb(17, 83, 149); }",
    );
    await Deno.symlink(
      join(work, "real", "index.html"),
      join(work, "linked", "index.html"),
    );
    await Deno.writeTextFile(join(work, "page.html"), "<h1>Raw query</h1>");

    const symlinkRedirect = await service.response(
      new Request(
        "http://localhost/api/local-file?" + new URLSearchParams({
          session: "tstv1-fixture",
          path: "linked/index.html",
          query: "lang=ja",
        }),
      ),
    );
    assertEquals(symlinkRedirect.status, 302);
    const location = symlinkRedirect.headers.get("Location")!;
    const parsedLocation = new URL(location);
    assertEquals(parsedLocation.hash, "");
    assertEquals(parsedLocation.search, "?lang=ja");
    assert(parsedLocation.pathname.endsWith("/real/index.html"));

    const served = await service.pathResponse(new Request(location));
    assertEquals(served.status, 200);
    assertEquals(
      served.headers.get("Content-Type"),
      "text/html; charset=utf-8",
    );
    assertEquals(await served.text(), html);

    const css = await service.pathResponse(
      new Request(new URL("style.css", location)),
    );
    assertEquals(css.status, 200);
    assertEquals(css.headers.get("Content-Type"), "text/css; charset=utf-8");
    await css.body?.cancel();

    // Document query ?raw=1 stays rendered HTML in path mode, while OTK raw=1 serves text/plain.
    const rawDocRedirect = await service.response(
      new Request(
        "http://localhost/api/local-file?" + new URLSearchParams({
          session: "tstv1-fixture",
          path: "page.html",
          query: "raw=1",
        }),
      ),
    );
    assertEquals(rawDocRedirect.status, 302);
    const rawDocLocation = rawDocRedirect.headers.get("Location")!;
    assertEquals(new URL(rawDocLocation).search, "?raw=1");
    assertEquals(new URL(rawDocLocation).hash, "");

    const rawDocServed = await service.pathResponse(
      new Request(rawDocLocation),
    );
    assertEquals(rawDocServed.status, 200);
    assertEquals(
      rawDocServed.headers.get("Content-Type"),
      "text/html; charset=utf-8",
    );
    assertEquals(await rawDocServed.text(), "<h1>Raw query</h1>");

    const rawText = await service.response(
      new Request(
        "http://localhost/api/local-file?" + new URLSearchParams({
          session: "tstv1-fixture",
          path: "page.html",
          raw: "1",
        }),
      ),
    );
    assertEquals(rawText.status, 200);
    assertEquals(
      rawText.headers.get("Content-Type"),
      "text/plain; charset=utf-8",
    );
    assertEquals(await rawText.text(), "<h1>Raw query</h1>");

    // Malformed segments that survive WHATWG Request URL normalization return 400.
    for (
      const badUrl of [
        `http://localhost/api/local-file/tstv1-fixture${work}/a%2fb.html`,
        `http://localhost/api/local-file/tstv1-fixture${work}//page.html`,
        `http://localhost/api/local-file/tstv1-fixture/${work}/page.html`,
        `http://localhost/api/local-file/tstv1-fixture${work}/page.html/`,
        `http://localhost/api/local-file/tstv1-fixture${work}/bad%ZZ.css`,
        `http://localhost/api/local-file/tstv1-fixture${work}/bad%00.css`,
      ]
    ) {
      assertEquals(
        (await service.pathResponse(new Request(badUrl))).status,
        400,
        badUrl,
      );
    }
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
  const second = local.response(request("cancelled", cancel.signal));
  const dismissed = assertRejects(() => second, DOMException, "aborted");
  const third = local.response(request("last"));
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assertEquals(issued, ["image"]);
  cancel.abort();
  await dismissed;
  finish();
  await first;
  await third;
  assertEquals(issued, ["image", "last"]);
});
