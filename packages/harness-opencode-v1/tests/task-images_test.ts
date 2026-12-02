// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { DigestImages } from "@otk/harness";
import { opencodeV1DigestMigrations } from "../digest-migrations.ts";
import { OpencodeV1DigestSink } from "../digest.ts";
import { OperationFailure } from "@otk/protocol";
import { cfg } from "../../../tests/support/config.ts";
import { v1SqlImageAttachment, v1SqlImageFacts } from "../task-images.ts";

Deno.test("V1 API image reads use the exact message and attachment without SQL", async () => {
  using sql = new DatabaseSync(":memory:");
  for (const migration of opencodeV1DigestMigrations.migrations) {
    sql.exec(await Deno.readTextFile(migration.sql));
  }
  const settings = cfg();
  const messageID = "msg_image", nativeID = "ses_one";
  const file = {
    type: "file",
    id: "prt_image",
    sessionID: nativeID,
    messageID,
    mime: "image/png",
    filename: "image.png",
    url: "data:image/png;base64,AAAA",
  };
  const info = { id: messageID, sessionID: nativeID, role: "user" };
  const paths: string[] = [];
  const sink = new OpencodeV1DigestSink(
    settings,
    settings.digest,
    {
      sql,
      read: () => undefined,
      known: () => [],
      turn: () => undefined,
      transaction: (run) => run(),
      write() {},
      publish() {},
      diagnostic() {},
    },
    ((input: URL) => {
      paths.push(input.pathname);
      return Promise.resolve(Response.json({ info, parts: [file] }));
    }) as typeof fetch,
    () => {
      throw new Error("No SQL in this fixture");
    },
  );
  try {
    const signal = new AbortController().signal;
    const ref = {
      sessionID: "opcv1-ses_one",
      messageID,
      partID: "file:0",
      maxBytes: 1000,
    };
    const read = (input: typeof ref) =>
      sink.readers["images.attachment"]!(input, signal);
    assertEquals((await read(ref))[0]?.part.dataBase64, "AAAA");
    assertEquals(paths, ["/session/ses_one/message/msg_image"]);
    assertEquals(await read({ ...ref, sessionID: "opcv1-ses_other" }), []);
    assertEquals(await read({ ...ref, messageID: "msg_other" }), []);
    assertEquals(await read({ ...ref, partID: "file:1" }), []);
    assertEquals(await read({ ...ref, partID: "file:00" }), []);
    await assertRejects(() => read({ ...ref, maxBytes: 2 }), OperationFailure);
    file.url = "https://example.test/image.png";
    assertEquals(await read(ref), []);
    file.url = "data:image/png;base64,AAAA";
    file.mime = "text/plain";
    assertEquals(await read(ref), []);
  } finally {
    sink.close();
  }
});

Deno.test("V1 image index upgrades without losing headers and resolves tool attachment identities", async () => {
  using native = new DatabaseSync(":memory:");
  using digest = new DatabaseSync(":memory:");
  for (const migration of opencodeV1DigestMigrations.migrations) {
    digest.exec(await Deno.readTextFile(migration.sql));
  }
  native.exec(
    "CREATE TABLE message(id TEXT,session_id TEXT,data TEXT); CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,data TEXT)",
  );
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const file = (filename: string) => ({
    type: "file",
    filename,
    mime: "image/png",
    url: `data:image/png;base64,${png}`,
  });
  native.prepare(
    "INSERT INTO message VALUES('user','ses_one',?),( 'reply','ses_one',?)",
  ).run(
    JSON.stringify({ role: "user" }),
    JSON.stringify({ role: "assistant", agent: "build" }),
  );
  const put = native.prepare("INSERT INTO part VALUES(?,?,'ses_one',?)");
  const promptText = "Screenshot context. ".repeat(20);
  put.run("prt_0", "user", JSON.stringify({ type: "text", text: promptText }));
  put.run("prt_1", "user", JSON.stringify(file("pasted.png")));
  put.run(
    "prt_2",
    "reply",
    JSON.stringify({
      type: "tool",
      tool: "read",
      state: { status: "completed", attachments: [file("tool.png")] },
    }),
  );
  const id = "opcv1-ses_one",
    facts = v1SqlImageFacts(native, id, ["user", "reply"]);
  const images = new DigestImages(digest, "opcv1_transcript_image");
  images.replace(
    id,
    1,
    [...facts].map(([id, images], seq) => ({ id, images, seq, created: seq })),
  );
  assertEquals(
    images.page({ id, source: "attached", limit: 12 }, true).items.map((i) =>
      i.name
    ),
    ["pasted.png"],
  );
  assertEquals(
    images.page({ id, source: "attached", limit: 12 }, true).items[0].text,
    promptText.slice(0, 200),
  );
  const tool = images.page({ id, source: "tool", limit: 12 }, true).items[0];
  assertEquals([tool.name, tool.partID], ["tool.png", "tool:prt_2:0"]);
  assertEquals(
    JSON.stringify(digest.prepare("SELECT * FROM opcv1_transcript_image").all())
      .includes(png),
    false,
  );
  assertEquals(
    JSON.stringify(digest.prepare("SELECT * FROM opcv1_transcript_image").all())
      .includes(promptText),
    false,
  );
  const input = {
    sessionID: id,
    messageID: "reply",
    partID: tool.partID,
    maxBytes: 10000,
  };
  assertEquals(v1SqlImageAttachment(native, input)[0]?.part.dataBase64, png);
  assertEquals(
    v1SqlImageAttachment(native, { ...input, sessionID: "opcv1-ses_other" }),
    [],
  );
  assertEquals(
    v1SqlImageAttachment(native, { ...input, partID: "tool:prt_2:1" }),
    [],
  );
});
