// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { projectAvatarFace } from "../components/project-avatar.ts";

Deno.test("projectAvatarFace keeps a set icon and falls back to an initial by default", () => {
  assertEquals(
    projectAvatarFace({ name: "otk", src: "data:image/svg+xml;base64,AA==" }),
    { kind: "image", src: "data:image/svg+xml;base64,AA==" },
  );
  assertEquals(projectAvatarFace({ name: "  otk" }), {
    kind: "initial",
    text: "O",
  });
  assertEquals(
    projectAvatarFace({
      name: "otk",
      src: "https://example.invalid/icon.png",
      failed: "https://example.invalid/icon.png",
    }),
    { kind: "initial", text: "O" },
  );
  assertEquals(
    projectAvatarFace({
      name: "otk",
      src: "https://example.invalid/next.png",
      failed: "https://example.invalid/icon.png",
    }),
    { kind: "image", src: "https://example.invalid/next.png" },
  );
});

Deno.test("projectAvatarFace omits any fallback when fallback is none", () => {
  assertEquals(
    projectAvatarFace({
      name: "otk",
      src: "data:image/svg+xml;base64,AA==",
      fallback: "none",
    }),
    { kind: "image", src: "data:image/svg+xml;base64,AA==" },
  );
  assertEquals(
    projectAvatarFace({ name: "otk", fallback: "none" }),
    { kind: "none" },
  );
  assertEquals(
    projectAvatarFace({
      name: "otk",
      src: "https://example.invalid/broken.png",
      failed: "https://example.invalid/broken.png",
      fallback: "none",
    }),
    { kind: "none" },
  );
  assertEquals(
    projectAvatarFace({
      name: "otk",
      src: "data:image/svg+xml;base64,BB==",
      failed: "https://example.invalid/broken.png",
      fallback: "none",
    }),
    { kind: "image", src: "data:image/svg+xml;base64,BB==" },
  );
});
