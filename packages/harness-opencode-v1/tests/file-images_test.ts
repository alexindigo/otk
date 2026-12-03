// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { mapMessage, mapPart } from "../map.ts";
import { v1ImageFacts } from "../task-images.ts";
Deno.test("transcript mapping retains original image display sources without loading unrelated upload bytes into file metadata", () => {
  const raw = {
    id: "part",
    sessionID: "session",
    messageID: "message",
    type: "file",
    filename: "sample.png",
    mime: "image/png",
    url: "data:image/png;base64,AQID",
  };
  const image = mapPart(raw);
  assertEquals(image.kind === "file" && image.url, raw.url);
  const file = mapPart({
    ...raw,
    filename: "notes.txt",
    mime: "text/plain",
    url: "data:text/plain;base64,cHJpdmF0ZS1ieXRlcw==",
  });
  assertEquals(file.kind === "file" && file.name, "notes.txt");
  assertEquals(JSON.stringify(file).includes("cHJpdmF0ZS1ieXRlcw=="), false);
  const absent = mapPart({ ...raw, url: undefined });
  assertEquals(absent.kind === "file" && absent.url, undefined);
});

Deno.test("V1 transcript images borrow the existing native file ordinal", () => {
  const info = {
    id: "msg_upload",
    sessionID: "ses_image",
    role: "user" as const,
    time: { created: 1 },
  };
  const file = { sessionID: info.sessionID, messageID: info.id, type: "file" };
  const parts = [
    {
      ...file,
      id: "prt_text",
      mime: "text/plain",
      url: "data:text/plain;base64,AAAA",
    },
    {
      ...file,
      id: "opaque-native-image-id",
      mime: "image/png",
      url: "data:image/png;base64,AAAA",
    },
    {
      ...file,
      id: "external",
      mime: "image/png",
      url: "https://example.test/image.png",
    },
  ];
  const message = mapMessage(info, parts);
  const [image] = v1ImageFacts(info, parts);
  const posted = message.parts[1], external = message.parts[2];
  assert(posted.kind === "file" && external.kind === "file");
  assertEquals(posted.picture, {
    messageID: info.id,
    partID: image.partID,
  });
  assertEquals(image.partID, "file:1");
  assertEquals(external.picture, undefined);
});
