// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { InlineImages } from "../../../core/files/inline-images.ts";
import { cfg } from "./support.ts";
import { decodeBase64 } from "@std/encoding/base64";

Deno.test("inline image byte admission is FIFO, bounded and abortable", async () => {
  const issued: string[] = [];
  const readers = new Map<string, () => void>();
  const service = new InlineImages({
    directory: () => Promise.resolve("/fixture"),
    concurrency: 1,
    limits: { maxbytes: 1024, maxpixels: 1000 },
    files: {
      imageFacts: () => Promise.resolve([]),
      async imageBytes(_directory, path) {
        issued.push(path);
        await new Promise<void>((resolve) => readers.set(path, resolve));
        return { fact: { path, reason: "missing", status: "unavailable" } };
      },
    },
  });
  const get = (path: string, signal?: AbortSignal) =>
    service.response(
      new Request(
        `http://localhost/api/inline-image?session=tstv1-fixture&path=${path}`,
        { signal },
      ),
      cfg(),
    );
  const drain = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const cancel = new AbortController();
  const a = get("first"), b = get("retired", cancel.signal), c = get("last");
  const dismissed = assertRejects(() => b, DOMException, "aborted");
  await drain();
  assertEquals(issued, ["first"]);
  cancel.abort();
  await dismissed;
  readers.get("first")!();
  assertEquals(await (await a).text(), "Not found");
  await drain();
  assertEquals(issued, ["first", "last"]);
  readers.get("last")!();
  assertEquals((await c).status, 404);
});

Deno.test("inline image serves exactly one authenticated attachment with image limits", async () => {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const get = (options = { maxbytes: 1000, maxpixels: 1000 }) => {
    const inline = new InlineImages({
      directory: () => Promise.reject(new Error("Not a path")),
      limits: options,
      concurrency: 1,
      files: {
        imageFacts: () => Promise.resolve([]),
        imageBytes: () => Promise.reject(new Error("Not a path")),
      },
      attachment: (ref) =>
        Promise.resolve(
          ref.messageID === "msg" && ref.sessionID === "tstv1-fixture"
            ? {
              kind: "file",
              source: "upload",
              mime: "image/png",
              name: "exact.png",
              dataBase64: png,
            }
            : null,
        ),
    });
    return (query = "message=msg&part=tool:read_1:1", headers?: HeadersInit) =>
      inline.response(
        new Request(
          `http://localhost/api/inline-image?session=tstv1-fixture&${query}`,
          { headers },
        ),
        cfg(),
      );
  };
  const response = await get()();
  assertEquals(response.status, 200);
  assertEquals(response.headers.get("Content-Type"), "image/png");
  assertEquals(new Uint8Array(await response.arrayBuffer()), decodeBase64(png));
  assertEquals(
    (await get()(undefined, { "If-None-Match": response.headers.get("ETag")! }))
      .status,
    304,
  );
  assertEquals((await get()("message=other&part=file:0")).status, 404);
  assertEquals((await get()("message=msg&part=file:0&path=/f")).status, 400);
  assertEquals((await get()("message=msg&part=tool:1:-1")).status, 400);
  assertEquals(
    (await get()(undefined, {
      Origin: "https://other.example",
      "Sec-Fetch-Site": "cross-site",
    })).status,
    403,
  );
  assertEquals((await get({ maxbytes: 1, maxpixels: 1000 })()).status, 413);
  assertEquals((await get({ maxbytes: 1000, maxpixels: 0 })()).status, 413);
});
