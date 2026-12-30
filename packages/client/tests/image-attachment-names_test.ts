// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  imageFileExtension,
  isGenericClipboardImageName,
  nextImageAttachmentName,
} from "../draft-content.ts";
import type { Chip } from "../drafts.ts";

function image(name: string, label = `@${name}`): Pick<Chip, "label" | "part"> {
  return {
    label,
    part: {
      kind: "file",
      source: "upload",
      name,
      mime: "image/png",
      dataBase64: "",
    },
  };
}

Deno.test("image extensions prefer recognized filenames then MIME then PNG", () => {
  for (
    const extension of ["png", "jpg", "jpeg", "webp", "gif", "svg", "avif"]
  ) {
    assertEquals(
      imageFileExtension("image/jpeg", `Photo.${extension.toUpperCase()}`),
      extension,
    );
  }
  for (
    const [mime, extension] of [
      ["image/png", "png"],
      ["image/jpeg", "jpg"],
      ["image/webp", "webp"],
      ["image/gif", "gif"],
      ["image/svg+xml", "svg"],
      ["image/avif", "avif"],
      ["application/octet-stream", "png"],
    ]
  ) {
    assertEquals(imageFileExtension(mime, "without-extension"), extension);
  }
  assertEquals(imageFileExtension("image/jpeg", "not-an-image.txt"), "jpg");
});

Deno.test("generic clipboard names include browser placeholders but not real filenames", () => {
  for (
    const name of [
      "",
      " ",
      "image",
      "image.png",
      "IMAGE.JPEG",
      "image.webp",
      "image.avif",
      "image.gif",
    ]
  ) {
    assertEquals(isGenericClipboardImageName(name), true, name);
  }
  for (const name of ["photo.png", "image-1.png", "image.backup.png"]) {
    assertEquals(isGenericClipboardImageName(name), false, name);
  }
});

Deno.test("clipboard images reuse the lowest free number from names and inline labels", () => {
  assertEquals(
    nextImageAttachmentName([], "", "image/png"),
    "pasted-image-1.png",
  );
  const chips = [
    image("PASTED-IMAGE-1.PNG"),
    image("older-name.png", "@pasted-image-3.png"),
    image("pasted-image-4.png", "Image 4"),
  ];
  assertEquals(
    nextImageAttachmentName(chips, "image.png", "image/png"),
    "pasted-image-2.png",
  );
  assertEquals(
    nextImageAttachmentName(chips.slice(1), "image.png", "image/png"),
    "pasted-image-1.png",
  );
  assertEquals(
    nextImageAttachmentName([], "image", "image/jpeg"),
    "pasted-image-1.jpg",
  );
  assertEquals(
    nextImageAttachmentName([], "image.webp", "image/png"),
    "pasted-image-1.webp",
  );
});

Deno.test("real image filenames keep basenames and disambiguate before the extension", () => {
  const chips = [image("Photo.PNG"), image("photo-2.png")];
  assertEquals(
    nextImageAttachmentName(chips, " /pictures/photo.png ", "image/png"),
    "photo-3.png",
  );
  assertEquals(
    nextImageAttachmentName([], "C:\\pictures\\screen.jpeg", "image/png"),
    "screen.jpeg",
  );
  assertEquals(
    nextImageAttachmentName([], "screenshot", "image/webp"),
    "screenshot.webp",
  );
  assertEquals(
    nextImageAttachmentName(
      [image("screenshot.webp")],
      "screenshot",
      "image/webp",
    ),
    "screenshot-2.webp",
  );
});
