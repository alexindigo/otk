// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import {
  attachmentImageUrl,
  createImageReads,
  DEFAULT_IMAGE_CACHE_MAX_BYTES,
  estimateImageSourceBytes,
  imageFactsLine,
  imageFolderDisplayPath,
  imageFolderGrantChoices,
  imageReason,
  imageSource,
  inlineImageUrl,
  messageImageSource,
  pictureSource,
  readInlineImage,
} from "../inline-images.ts";

const api = new URL("https://otk.test/api/");
const session = "opcv2-ses_example";
const ref = { messageID: "msg_example", partID: "file:0" };
const dataURL = "data:image/png;base64,AAAA";

Deno.test("image source byte estimates count UTF-16 storage", () => {
  assertEquals(DEFAULT_IMAGE_CACHE_MAX_BYTES, 64 * 1024 * 1024);
  assertEquals(estimateImageSourceBytes(undefined), 0);
  assertEquals(estimateImageSourceBytes(""), 0);
  assertEquals(estimateImageSourceBytes("abc"), 6);
  assertEquals(estimateImageSourceBytes("\u{1f600}"), 4);
});

Deno.test("image cache evicts the least recently used unleased cell on insertion", () => {
  const evicted: string[] = [];
  const reads = createImageReads(() => Promise.resolve(null), undefined, {
    maxBytes: 8,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ src: "aa" });
  const second = reads({ src: "bb" });
  assertStrictEquals(reads({ src: "aa" }), first);
  const third = reads({ src: "cc" });
  assertEquals(evicted, ["bb"]);
  assertStrictEquals(reads({ src: "aa" }), first);
  assertStrictEquals(reads({ src: "cc" }), third);
  assertNotStrictEquals(reads({ src: "bb" }), second);
  assertEquals(evicted, ["bb", "aa"]);
});

Deno.test("image cache accounts for late stored bytes without counting the displayed alias twice", () => {
  const evicted: string[] = [];
  const reads = createImageReads(() => Promise.resolve(null), undefined, {
    maxBytes: 10,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ key: "first", src: "a" });
  reads({ src: "b" });
  first.start();
  assertStrictEquals(
    reads({ key: "first", src: "a", stored: "AAA" }),
    first,
  );
  assertEquals(first.state.value?.src, "AAA");
  assertEquals(evicted, []);
  reads({ src: "c" });
  assertEquals(evicted, ["b"]);
  assertStrictEquals(reads({ key: "first", src: "a" }), first);
});

Deno.test("image cache accounts for stored bytes before loading", () => {
  const evicted: string[] = [];
  const reads = createImageReads(() => Promise.resolve(null), undefined, {
    maxBytes: 6,
    onEvict: (src) => evicted.push(src),
  });
  reads({ src: "b" });
  const first = reads({ key: "first", src: "a", stored: "AA" });
  assertEquals(evicted, ["b"]);
  assertEquals(first.state, { tag: "loading" });
  first.start();
  reads({ src: "c" });
  assertEquals(evicted, ["b", "AA"]);
});

Deno.test("image cache evicts unleased cells when equivalent acquisition resolves", async () => {
  const pending = Promise.withResolvers<string>();
  const evicted: string[] = [];
  const reads = createImageReads(() => pending.promise, undefined, {
    maxBytes: 8,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ key: "first", src: "a" });
  first.start();
  reads({ src: "b" });
  pending.resolve("AAA");
  await pending.promise;
  assertEquals(first.state.value?.src, "AAA");
  assertEquals(evicted, ["b"]);
  reads({ src: "c" });
  assertEquals(evicted, ["b", "AAA"]);
});

Deno.test("image cache keeps both stored fallback and newly acquired bytes in its budget", async () => {
  const pending = Promise.withResolvers<string>();
  const evicted: string[] = [];
  const reads = createImageReads(() => pending.promise, undefined, {
    maxBytes: 12,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ key: "first", src: "a", stored: "SS" });
  const release = first.retain();
  first.start();
  first.failed(first.state.value!);
  reads({ src: "b" });
  pending.resolve("AAA");
  await pending.promise;
  assertEquals(first.state.value?.src, "AAA");
  assertEquals(evicted, ["b"]);
  release();
  assertEquals(evicted, ["b"]);
});

Deno.test("image cache budgets newly offered stored bytes even after the equivalent image is ready", async () => {
  const evicted: string[] = [];
  const reads = createImageReads(() => Promise.resolve("AAA"), undefined, {
    maxBytes: 12,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ key: "first", src: "a" });
  first.start();
  await Promise.resolve();
  reads({ src: "bb" });
  assertEquals(evicted, []);
  assertStrictEquals(
    reads({ key: "first", src: "a", stored: "SS" }),
    first,
  );
  assertEquals(first.state.tag, "ready");
  assertEquals(first.state.value?.src, "AAA");
  assertEquals(evicted, ["bb"]);
  reads({ src: "c" });
  assertEquals(evicted, ["bb", "AAA"]);
});

Deno.test("image cache never evicts leased cells and only the final idempotent release makes one eligible", () => {
  const evicted: string[] = [];
  const reads = createImageReads(() => Promise.resolve(null), undefined, {
    maxBytes: 4,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ src: "aa" });
  const releaseFirst = first.retain();
  const releaseAgain = first.retain();
  const second = reads({ src: "bb" });
  const releaseSecond = second.retain();
  assertEquals(evicted, []);
  assertStrictEquals(reads({ src: "aa" }), first);
  assertStrictEquals(reads({ src: "bb" }), second);
  releaseFirst();
  releaseFirst();
  assertEquals(evicted, []);
  releaseAgain();
  releaseAgain();
  assertEquals(evicted, ["aa"]);
  assertStrictEquals(reads({ src: "bb" }), second);
  releaseSecond();
  assertEquals(evicted, ["aa"]);
});

Deno.test("image cache release can evict the just released oldest cell instead of a newer unleased cell", () => {
  const evicted: string[] = [];
  const reads = createImageReads(() => Promise.resolve(null), undefined, {
    maxBytes: 4,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ src: "aa" });
  const release = first.retain();
  reads({ src: "bb" });
  assertEquals(evicted, []);
  release();
  assertEquals(evicted, ["aa"]);
  reads({ src: "bb" });
  assertEquals(evicted, ["aa"]);
});

Deno.test("image cache restores render-batch evictions on retain and budgets every later release", async () => {
  const sources = ["aaa", "bbb", "ccc"].map((src) => ({ key: src, src }));
  const pending = sources.map(() => Promise.withResolvers<string>());
  const requested: string[] = [], evicted: string[] = [];
  const reads = createImageReads(
    (source) => {
      requested.push(source.src);
      return pending[sources.findIndex(({ src }) => src === source.src)]
        .promise;
    },
    undefined,
    {
      maxBytes: 12,
      onEvict: (src) => evicted.push(src),
    },
  );
  // Construct all reads before any mount effect can retain them.
  const batch = sources.map(reads);
  assertEquals(evicted, ["aaa"]);
  const releases = batch.map((read) => read.retain());
  for (const read of batch) read.start();
  assertEquals(requested, ["aaa", "bbb", "ccc"]);
  assertEquals(evicted, ["aaa", "bbb", "ccc"]);
  for (const [index, request] of pending.entries()) {
    request.resolve(["AAAA", "BBBB", "CCCC"][index]);
  }
  await Promise.all(pending.map((request) => request.promise));
  for (const [index, read] of batch.entries()) {
    assertEquals(read.state.tag, "ready");
    assertEquals(read.state.value?.src, ["AAAA", "BBBB", "CCCC"][index]);
    assertStrictEquals(reads(sources[index]), read);
  }
  // Each leased cell holds 6 source bytes and 8 acquired bytes, over budget
  // even by itself. Every final release must remove its entire 14 bytes.
  for (const [index, release] of releases.entries()) {
    release();
    release();
    assertEquals(
      evicted,
      ["aaa", "bbb", "ccc", ...["AAAA", "BBBB", "CCCC"].slice(0, index + 1)],
    );
  }
  reads({ src: "dd" });
  reads({ src: "eeee" });
  assertEquals(evicted, ["aaa", "bbb", "ccc", "AAAA", "BBBB", "CCCC"]);
  reads({ src: "f" });
  assertEquals(evicted, ["aaa", "bbb", "ccc", "AAAA", "BBBB", "CCCC", "dd"]);
});

Deno.test("a retained evicted image can load beside its replacement without leaking cached bytes", async () => {
  const pending = Promise.withResolvers<string>();
  const requested: string[] = [], evicted: string[] = [];
  const reads = createImageReads(
    (source) => {
      requested.push(source.src);
      return pending.promise;
    },
    undefined,
    {
      maxBytes: 8,
      onEvict: (src) => evicted.push(src),
    },
  );
  const source = { key: "shared", src: "aa" };
  const first = reads(source);
  reads({ src: "bbb" });
  const replacement = reads(source);
  assertNotStrictEquals(replacement, first);
  assertEquals(evicted, ["aa", "bbb"]);
  const releaseReplacement = replacement.retain();
  const releaseFirst = first.retain();
  first.start();
  assertEquals(requested, ["aa"]);
  pending.resolve("AAAAAA");
  await pending.promise;
  assertEquals(first.state.tag, "ready");
  assertEquals(first.state.value?.src, "AAAAAA");
  assertStrictEquals(reads(source), replacement);
  assertEquals(replacement.state, { tag: "loading" });
  // Only the replacement's 4 bytes count, not the detached read's 16.
  reads({ src: "bb" });
  assertEquals(evicted, ["aa", "bbb"]);
  reads({ src: "c" });
  assertEquals(evicted, ["aa", "bbb", "bb"]);
  first.failed(first.state.value!);
  assertEquals(first.state.tag, "failed");
  assertEquals(replacement.state, { tag: "loading" });
  releaseFirst();
  releaseFirst();
  releaseReplacement();
  assertEquals(evicted, ["aa", "bbb", "bb"]);
  assertStrictEquals(reads(source), replacement);
  reads({ src: "d" });
  assertEquals(evicted, ["aa", "bbb", "bb"]);
  reads({ src: "e" });
  assertEquals(evicted, ["aa", "bbb", "bb", "c"]);
});

Deno.test("evicted image acquisition cannot publish stale bytes or resurrect its cache cell", async () => {
  const pending = Promise.withResolvers<string>();
  const evicted: string[] = [];
  const reads = createImageReads(() => pending.promise, undefined, {
    maxBytes: 2,
    onEvict: (src) => evicted.push(src),
  });
  const first = reads({ key: "first", src: "a" });
  first.start();
  const second = reads({ src: "b" });
  assertEquals(evicted, ["a"]);
  const replacement = reads({ key: "first", src: "a" });
  assertNotStrictEquals(replacement, first);
  const release = replacement.retain();
  assertEquals(evicted, ["a", "b"]);
  pending.resolve("stale".repeat(100));
  await pending.promise;
  assertEquals(first.state, { tag: "loading" });
  assertEquals(replacement.state, { tag: "loading" });
  assertStrictEquals(reads({ key: "first", src: "a" }), replacement);
  assertEquals(evicted, ["a", "b"]);
  release();
  const current = reads({ src: "b" });
  assertNotStrictEquals(current, second);
  assertEquals(evicted, ["a", "b", "a"]);
});

Deno.test("an evicted image request's rejection cannot fail its replacement", async () => {
  const pending = Promise.withResolvers<string>();
  const reads = createImageReads(() => pending.promise, undefined, {
    maxBytes: 2,
  });
  const first = reads({ key: "first", src: "a" });
  first.start();
  reads({ src: "b" });
  const replacement = reads({ key: "first", src: "a" });
  pending.reject(new Error("stale image request failed"));
  await pending.promise.catch(() => {});
  assertEquals(first.state, { tag: "loading" });
  assertEquals(replacement.state, { tag: "loading" });
  assertStrictEquals(reads({ key: "first", src: "a" }), replacement);
});

Deno.test("sent image surfaces join stored bytes and fence a stale route failure", async () => {
  const fetched = Promise.withResolvers<string>();
  let requests = 0;
  const read = createImageReads(() => {
    requests++;
    return fetched.promise;
  });
  const fromGallery = pictureSource(api, session, ref);
  const thumbnail = read(fromGallery);
  thumbnail.start();
  assertEquals(requests, 1);
  const fromMessage = messageImageSource({
    url: dataURL,
    mime: "image/png",
    picture: ref,
  }, { api, sessionID: session })!;
  assertEquals(read(fromMessage), thumbnail);
  const bytes = thumbnail.state.value!;
  assertEquals(bytes.src, dataURL);
  fetched.reject(new Error("image request failed"));
  await fetched.promise.catch(() => {});
  thumbnail.loaded(bytes);
  assertEquals(read(fromGallery).state, { tag: "ready", value: bytes });
  assertEquals(requests, 1);
});

Deno.test("sent images use only a stored data URL or an equivalent message reference", async () => {
  const endpoint = { api, sessionID: session };
  let requests = 0;
  const denied = createImageReads(() => {
    requests++;
    return Promise.reject(new Error("HTTP 503"));
  });
  const stored = messageImageSource({
    url: dataURL,
    mime: "image/png",
    picture: ref,
  }, endpoint)!;
  const picture = denied(stored);
  picture.start();
  assertEquals(picture.state.value?.src, dataURL);
  assertEquals(requests, 0);
  const part = {
    mime: "image/png",
    url: "file:///Downloads/a.png",
    picture: ref,
  };
  assertEquals(
    messageImageSource(part, endpoint),
    pictureSource(api, session, ref),
  );
  assertEquals(messageImageSource(part), undefined);
  const missing = createImageReads(() => Promise.resolve(null))(
    pictureSource(api, session, ref),
  );
  missing.start();
  await Promise.resolve();
  assertEquals(missing.state, {
    tag: "failed",
    cause: { kind: "info", text: "Image unavailable" },
  });
  picture.failed(picture.state.value!);
  await Promise.resolve();
  assertEquals(requests, 1);
  assertEquals(picture.state, {
    tag: "failed",
    cause: { kind: "info", text: "Couldn't load attachment" },
  });
});

Deno.test("remote image reuse detects raster bytes behind a generic MIME type", async () => {
  const bytes = Uint8Array.fromBase64(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPn8AAAAASUVORK5CYII=",
  );
  const url = `data:application/octet-stream;base64,${bytes.toBase64()}`;
  const file = await readInlineImage(url, "download", false);
  assertEquals(file.type, "image/png");
  assertEquals(new Uint8Array(await file.arrayBuffer()), bytes);
  await assertRejects(
    () =>
      readInlineImage(
        "data:application/octet-stream,plain%20text",
        "fake.png",
        false,
      ),
    Error,
    "Not an image",
  );
});

Deno.test("image source classification reuses POSIX path semantics and keeps remote URLs", () => {
  for (
    const [raw, path] of [
      ["/home/u/a.png", "/home/u/a.png"],
      ["~/a.png", "~/a.png"],
      ["./a.png", "./a.png"],
      ["shots/a.png", "shots/a.png"],
      ["file:///a.png", "/a.png"],
      ["a.png:5", "a.png"],
    ]
  ) {
    assertEquals(imageSource(raw), { kind: "local", mention: { raw, path } });
    assertEquals(imageSource(raw, "win32"), undefined);
  }
  for (
    const raw of [
      "file://host/a.png",
      "javascript:x",
      "//example.test/p.png",
      "https:///foo.png",
      "http://\\foo.png",
      "http:foo.png",
      "data:image/png;base64,AA\n",
    ]
  ) {
    assertEquals(imageSource(raw), undefined, raw);
  }
  assertEquals(imageSource("shots/a.svg?v=2#icon"), {
    kind: "local",
    mention: {
      raw: "shots/a.svg?v=2#icon",
      path: "shots/a.svg",
      search: "?v=2",
      hash: "#icon",
    },
  });
  assertEquals(imageSource("https://x/a.png"), {
    kind: "web",
    href: "https://x/a.png",
  });
  assertEquals(imageSource("data:image/png;base64,AA"), {
    kind: "data",
    href: "data:image/png;base64,AA",
  });
  assertEquals(
    attachmentImageUrl(
      new URL("https://x/otk/api/"),
      "opcv2-s&",
      "m?",
      "tool:p:1",
    ),
    "https://x/otk/api/inline-image?session=opcv2-s%26&message=m%3F&part=tool%3Ap%3A1",
  );
  assertEquals(
    inlineImageUrl(new URL("https://x/otk/api/"), "s&?", "~/a b.png"),
    "https://x/otk/api/inline-image?session=s%26%3F&path=%7E%2Fa+b.png",
  );
});

Deno.test("one image presenter vocabulary covers every service and load failure", () => {
  assertEquals(
    imageReason({ path: "p", status: "unavailable", reason: "outside" }),
    "Outside allowed folders",
  );
  assertEquals(
    imageReason({ path: "p", status: "unavailable", reason: "denied" }),
    "Not allowed",
  );
  assertEquals(
    imageReason({ path: "p", status: "unavailable", reason: "missing" }),
    "Not found",
  );
  assertEquals(
    imageReason({ path: "p", status: "unavailable", reason: "not-image" }),
    "Not an image",
  );
  assertEquals(
    imageReason({
      path: "p",
      status: "unavailable",
      reason: "too-large",
      size: 2_097_152,
      limit: 1_048_576,
    }),
    "Too large to show (2 MB, limit 1 MB)",
  );
  assertEquals(
    imageReason({
      path: "p",
      status: "unavailable",
      reason: "too-many-pixels",
      width: 12000,
      height: 9000,
    }),
    "Too many pixels (12000 x 9000)",
  );
  assertEquals(
    imageReason({ status: "unavailable", reason: "load-failed" }),
    "Couldn't load",
  );
  assertEquals(
    imageReason({ status: "unavailable", reason: "unsupported" }),
    "This server can't show local images",
  );
  assertEquals(
    imageFactsLine({
      path: "p",
      resolved: "/p",
      name: "p",
      status: "image",
      mime: "image/png",
      width: 320,
      height: 200,
      size: 1024,
    }),
    "PNG image · 320 x 200 · 1 KB",
  );
});

Deno.test("imageFolderDisplayPath derives parent folders and rejects filesystem root", () => {
  assertEquals(
    imageFolderDisplayPath("/home/user/.cache/agent/tmp/images/ses_1/img.webp"),
    "/home/user/.cache/agent/tmp/images/ses_1",
  );
  assertEquals(
    imageFolderDisplayPath("~/Downloads/outside.png"),
    "~/Downloads",
  );
  assertEquals(imageFolderDisplayPath("~/pic.png"), "~");
  assertEquals(imageFolderDisplayPath("/root.png"), undefined);
  assertEquals(imageFolderDisplayPath("/"), undefined);
  assertEquals(
    imageFolderDisplayPath("file:///home/user/my%20shots/pic.png"),
    "/home/user/my shots",
  );
  assertEquals(
    imageFolderDisplayPath("file://localhost/var/shots/pic.png"),
    "/var/shots",
  );
  assertEquals(imageFolderDisplayPath("file:///root.png"), undefined);
  assertEquals(imageFolderDisplayPath("dir/pic.png"), "dir");
  assertEquals(imageFolderDisplayPath("../other/pic.png"), "../other");
  assertEquals(imageFolderDisplayPath("pic.png"), ".");
  assertEquals(imageFolderDisplayPath("   "), undefined);
});

Deno.test("imageFolderGrantChoices lists all 4 scopes and gates program availability", () => {
  const withoutProgram = imageFolderGrantChoices({
    folder: "~/Downloads",
    projectName: "otk",
  });
  assertEquals(
    withoutProgram.map((c) => [c.scope, c.label, c.programAvailable]),
    [
      ["session", "This session", true],
      ["project", "This project", true],
      ["program", "This program", false],
      ["all", "All sessions", true],
    ],
  );
  assertEquals(
    withoutProgram[1].tooltip,
    "Allow images from ~/Downloads across otk.",
  );
  assertEquals(withoutProgram[2].tooltip, "This project is not in a program.");

  const withProgram = imageFolderGrantChoices({
    folder: "~/Downloads",
    projectName: "otk",
    programName: "Studio",
  });
  assertEquals(withProgram[2], {
    scope: "program",
    label: "This program",
    tooltip: "Allow images from ~/Downloads across program Studio.",
    programAvailable: true,
  });
});
