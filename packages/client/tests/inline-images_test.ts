// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  attachmentImageUrl,
  createImageReads,
  imageFactsLine,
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
    const raw of ["file://host/a.png", "javascript:x", "//example.test/p.png"]
  ) {
    assertEquals(imageSource(raw), undefined);
  }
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
