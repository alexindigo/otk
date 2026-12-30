// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { HarnessError, ReadAdmission } from "@otk/harness";
import { MAX_PREVIEW_TEXT_BYTES } from "@otk/protocol";
import { cfg } from "../../tests/unit/core/support.ts";
import { LocalFiles } from "./local-files.ts";
import { LocalFileHttp, matchesIfNoneMatch } from "./local-file-http.ts";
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
    ): Promise<Response>;
    service: LocalFileHttp;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  const work = join(root, "work");
  await Deno.mkdir(work);
  const files = new LocalFiles({
    home: root,
    deny: [],
    roots: { roots: () => [work] },
  });
  const service = new LocalFileHttp({
    files,
    limits,
    reads: new ReadAdmission(undefined, 1),
    directory(id) {
      if (id !== "tstv1-fixture") throw new HarnessError("session", "Missing");
      return Promise.resolve(work);
    },
  });
  try {
    await run({
      root,
      work,
      service,
      get: (path, headers, session = "tstv1-fixture") =>
        service.response(
          new Request(
            "http://localhost/api/local-file?" +
              new URLSearchParams({ session, path }),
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
      const response = await get(path);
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
        const cached = await get(path, { "If-None-Match": validator });
        assertEquals(cached.status, 304, validator);
        assertEquals(cached.headers.get("ETag"), etag);
        assertEquals(await cached.text(), "");
      }
      await Deno.writeTextFile(join(work, path), "new bytes");
      const changed = await get(path, { "If-None-Match": etag });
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
