// SPDX-License-Identifier: LGPL-3.0-only
import { observedToolResult } from "../../../tests/support/transcript-observation.ts";
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { assertHostedOperationRejects } from "../../../tests/support/hosted-failures.ts";
import { DigestImages } from "../digest-images.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import {
  nativeImageFacts,
  sqlImageAttachment,
  sqlImageFacts,
} from "../task-images.ts";
import { decodeBase64 } from "@std/encoding/base64";
import {
  OpencodeV2DigestSink,
  OpencodeV2TranscriptDigestSink,
  type V2DigestStorage,
} from "../digest.ts";
import { V2Client } from "../client.ts";
import type { SessionID } from "@otk/contract";
import { IndexStore } from "../../../core/index/store.ts";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { v2TerminalReader } from "../../../tests/support/v2-terminal-reader.ts";
import { join } from "@std/path";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { mapMessage } from "../classify.ts";
import { toolContent } from "../tool-results.ts";
import { nativeMessageFact } from "../transcript-reports.ts";
import type { NativeMessage } from "../messages.ts";
import { registration } from "../registration.ts";

Deno.test("V2 reports mixed native tool results as ordered facts with exact image identity", function testNativeToolItems() {
  const uri = `media:${"b".repeat(64)}`;
  const raw = {
    id: "msg_mixed",
    type: "assistant",
    agent: "build",
    model: { providerID: "fake", id: "model" },
    time: { created: 1, completed: 2 },
    content: [{
      type: "tool",
      id: "tool_mixed",
      name: "subagent",
      time: { created: 1, completed: 2 },
      state: {
        status: "completed",
        input: {},
        content: [
          { type: "text", text: "**before**" },
          { type: "file", name: "image.png", mime: "image/png", uri },
          { type: "text", text: "**after**" },
        ],
      },
    }],
  } satisfies NativeMessage;
  const fact = nativeMessageFact(mapMessage(raw, "opcv2-image", { order: 1 }));
  const tool = fact.parts.find((part) => part.kind === "tool");
  assertEquals(tool?.call?.outputContent, {
    kind: "blocks",
    text: "**before**\n**after**",
    items: [
      { kind: "text", format: "markdown", text: "**before**" },
      {
        kind: "file",
        name: "image.png",
        mime: "image/png",
        uri,
        picture: { messageID: raw.id, partID: nativeImageFacts(raw)[0].partID },
      },
      { kind: "text", format: "markdown", text: "**after**" },
    ],
  });
});

Deno.test("V2 upload and inline tool projections share exact native image references", () => {
  const upload = {
    id: "msg_upload",
    type: "user",
    text: "Inspect this",
    time: { created: 1 },
    files: [{
      name: "sample.png",
      mime: "image/png",
      data: "AAAA",
      source: { type: "uri", uri: `media:${"a".repeat(64)}` },
    }],
  } as NativeMessage;
  const file = mapMessage(upload, "opcv2-ses_image", { order: 1 }).parts.find((
    p,
  ) => p.kind === "file")!;
  assertEquals(file.picture, {
    messageID: upload.id,
    partID: nativeImageFacts(upload)[0].partID,
  });

  const content = [{ type: "text", text: "Before the image" }, {
    type: "file",
    mime: "image/png",
    name: "Image",
    uri: "data:image/png;base64,AAAA",
  }];
  const native = {
    type: "assistant",
    content: [{
      type: "tool",
      id: "tool_img",
      name: "read",
      state: { content },
    }],
  } as NativeMessage;
  const result = observedToolResult(toolContent("read", content, {}, {}, {
    messageID: "msg_tool",
    toolID: "tool_img",
  }));
  assert(result?.kind === "blocks");
  const paragraph = result.blocks.at(-1);
  assert(paragraph?.b === "paragraph");
  const image = paragraph.inline[0];
  assert(image.i === "image");
  assertEquals(image.picture, {
    messageID: "msg_tool",
    partID: nativeImageFacts(native)[0].partID,
  });
});

test("V2 image attachment uses the exact managed worker read or the main HTTP capability", async function attachmentPlacement() {
  const root = await tempDir("managed-image-attachment-");
  const serviceFile = join(root, "service.json");
  const { db, digest } = v2TerminalReader(root, serviceFile, new IndexStore());
  const { harness, messages, attachments } = cfg();
  const id = "opcv2-ses_one" as SessionID;
  const ref = { message: "msg_image", part: "file:0" };
  const input = { id, ref, maxBytes: 100_000 };
  const mime = "image/png";
  const native = {
    name: "worker.png",
    mime,
    dataBase64: "QUJD".repeat(20_000),
  };
  const http = { name: "http.png", mime, dataBase64: "AAAA" };
  const path = "/api/session/ses_one/message/msg_image";
  const requests: string[] = [];
  let owner: string | undefined = "ses_one", text = "";
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function respond(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/info") {
        return Response.json({ version: "2.2.7", pid: 42 });
      }
      if (pathname === "/api/project") {
        return Response.json([{ id: "p", canonical: "/repo" }]);
      }
      requests.push(pathname);
      if (pathname !== path) return new Response(null, { status: 404 });
      return Response.json({
        data: {
          id: ref.message,
          sessionID: owner,
          type: "user",
          text,
          files: [{ name: http.name, mime, data: http.dataBase64 }],
        },
      });
    },
  );
  const url = `http://127.0.0.1:${server.addr.port}`;
  const abort = new AbortController();
  const { signal } = abort;
  const client = new V2Client(
    {
      endpoint: { url },
      version: "2.2.7",
      pid: 42,
    },
    harness.requestms,
    signal,
  );
  function host(managed: boolean) {
    // The adapter exposes the same HTTP capability in both cases. Only the
    // host's ability to select the managed reader changes.
    const fixture = hostedFixture(
      registration,
      {
        serviceFile,
        harness,
        messages,
        attachments: { ...attachments, maxbytes: 1024 },
      },
      managed ? { digest } : {},
      testPublication(messages),
    );
    Object.defineProperty(fixture.native.stream, "readClient", {
      value: client,
    });
    return fixture.capabilities.images!;
  }
  try {
    db.exec("INSERT INTO project VALUES ('p','/repo')");
    db.exec(`INSERT INTO session_v2 VALUES
      ('ses_one','p','/repo',NULL,1,2,NULL,NULL,'Image')`);
    db.prepare("INSERT INTO session_message VALUES(?,'ses_one','user',1,1,1,?)")
      .run(
        ref.message,
        JSON.stringify({
          files: [{ name: native.name, mime, data: native.dataBase64 }],
        }),
      );
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url,
        version: "2.2.7",
        pid: 42,
      }),
    );

    assertEquals(
      await digest.readMember({ member: "images.list", input: {} }, signal),
      { served: false },
    );
    assertEquals(
      await digest.readMember({ member: "images.attachment", input }, signal),
      { served: true, value: { attachment: native } },
    );
    assertEquals(
      await digest.readMember({
        member: "images.attachment",
        input: { ...input, ref: { ...ref, part: "file:1" } },
      }, signal),
      { served: true, value: {} },
    );

    const legacy = {
      sessionID: id,
      messageID: ref.message,
      partID: ref.part,
      maxBytes: input.maxBytes,
    };
    const readWorker = host(true).attachment;
    assertEquals(await readWorker(legacy, signal), {
      kind: "file",
      source: "upload",
      ...native,
    });
    await assertHostedOperationRejects(
      () => readWorker({ ...legacy, maxBytes: 2 }, signal),
    );
    assertEquals(requests, [], "a served worker failure must not call HTTP");

    const readMain = host(false).attachment;
    assertEquals(await readMain(legacy, signal), {
      kind: "file",
      source: "upload",
      ...http,
    });
    assertEquals(requests, [path]);
    assertEquals(await readMain({ ...legacy, partID: "file:1" }, signal), null);
    owner = "ses_foreign";
    assertEquals(await readMain(legacy, signal), null);
    owner = undefined;
    assertEquals(
      await readMain(legacy, signal),
      { kind: "file", source: "upload", ...http },
      "the scoped GET and matching ID prove ownership without a version pin",
    );
    owner = "ses_one";
    await assertHostedOperationRejects(
      () => readMain({ ...legacy, maxBytes: 2 }, signal),
    );
    text = "x".repeat(2048);
    await assertHostedOperationRejects(() => readMain(legacy, signal));
    assertEquals(requests, Array(6).fill(path));
  } finally {
    abort.abort();
    await client.join();
    await digest.stop();
    await server.shutdown();
    db.close();
  }
});

test("V2 API image reads use a scoped point request without SQL", async () => {
  using sql = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    sql.exec(await Deno.readTextFile(migration.sql));
  }
  const root = await tempDir("no-image-sql-");
  const attached = { name: "old.png", mime: "image/png", data: "AAAA" };
  const tool = {
    type: "file",
    mime: "image/png",
    name: "tool.png",
    uri: "data:image/png;base64,AAAA",
  };
  let media: Uint8Array<ArrayBuffer> = new Uint8Array(3), padding = "";
  let sessionID: string | undefined, version = "2.2.6";
  let inboxOwner = "ses_one";
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", media)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const requests: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({
          version,
          pid: 42,
        });
      }
      if (path === "/api/project") {
        return Response.json([{
          id: "p",
          canonical: "/repo",
        }]);
      }
      requests.push(path);
      if (path === `/api/experimental/media/${hash}`) {
        return new Response(
          media,
          { headers: { "Content-Type": "image/png" } },
        );
      }
      if (path === "/api/session/ses_one/inbox") {
        return Response.json({
          data: [{
            id: "msg_queued",
            sessionID: inboxOwner,
            type: "user",
            time: { created: 1 },
            delivery: "queue",
            payload: {
              text: "Queued prompt",
              files: [{
                ...attached,
                source: { type: "inline" },
              }],
            },
          }],
        });
      }
      if (path === "/api/session/ses_one/message/msg_prompt") {
        return Response.json({
          data: {
            id: "msg_prompt",
            type: "user",
            files: [attached],
            text: padding,
          },
        });
      }
      if (path === "/api/session/ses_one/message/msg_reply") {
        return Response.json({
          data: {
            id: "msg_reply",
            sessionID,
            type: "assistant",
            content: [{
              id: "tool_1",
              type: "tool",
              state: { content: [tool] },
            }],
          },
        });
      }
      return Response.json({
        _tag: "MessageNotFoundError",
        message: "No message",
      }, { status: 404 });
    },
  );
  const serviceFile = join(root, "service.json");
  const settings = cfg();
  const sink = new OpencodeV2DigestSink(
    {
      serviceFile,
      db: join(root, "absent.db"),
      requestms: 1000,
      attachments: { ...settings.attachments, maxbytes: 1024 },
    },
    settings.digest,
    {
      sql,
      read: () => undefined,
      turn: () => undefined,
      known: () => [],
      transaction: (run) => run(),
      write() {},
      publish() {},
      diagnostic() {},
    },
  );
  try {
    const register = () =>
      Deno.writeTextFile(
        serviceFile,
        JSON.stringify({
          url: `http://127.0.0.1:${server.addr.port}`,
          pid: 42,
          version,
        }),
      );
    await register();
    const signal = new AbortController().signal;
    const input = {
      sessionID: "opcv2-ses_one",
      messageID: "msg_prompt",
      partID: "file:0",
      maxBytes: 1000,
    };
    const read = (ref: typeof input) =>
      sink.readers["images.attachment"]!(ref, signal);
    assertEquals((await read(input))[0]?.part.dataBase64, "AAAA");
    assertEquals(requests, ["/api/session/ses_one/message/msg_prompt"]);
    const queued = { ...input, messageID: "msg_queued" };
    assertEquals((await read(queued))[0]?.part.dataBase64, "AAAA");
    inboxOwner = "ses_foreign";
    assertEquals(await read(queued), []);
    const toolInput = {
      ...input,
      messageID: "msg_reply",
      partID: "tool:tool_1:0",
    };
    assertEquals((await read(toolInput))[0]?.part.dataBase64, "AAAA");
    assertEquals(await read({ ...input, sessionID: "opcv2-ses_other" }), []);
    assertEquals(await read({ ...input, messageID: "msg_missing" }), []);
    assertEquals(await read({ ...input, partID: "file:00" }), []);
    assertEquals(await read({ ...toolInput, partID: "tool:other:0" }), []);
    await assertRejects(
      () => read({ ...input, maxBytes: 2 }),
      OperationFailure,
    );
    tool.uri = "https://example.test/tool.png";
    assertEquals(await read(toolInput), []);
    tool.uri = `media:${hash}`;
    // Stock 2.2.6 returns 404 MessageNotFoundError for a cross-session point
    // read and omits sessionID on success. If a session is sent, prove it here.
    assertEquals((await read(toolInput))[0]?.part.dataBase64, "AAAA");
    sessionID = "ses_other";
    const beforeForeign = requests.length;
    assertEquals(
      await read(toolInput),
      [],
      "foreign message must return no bytes",
    );
    assertEquals(requests.slice(beforeForeign), [
      "/api/session/ses_one/message/msg_reply",
    ]);
    sessionID = "ses_one";
    const beforeWrongPart = requests.length;
    assertEquals(await read({ ...toolInput, partID: "tool:tool_1:1" }), []);
    assertEquals(requests.slice(beforeWrongPart), [
      "/api/session/ses_one/message/msg_reply",
    ]);
    assertEquals((await read(toolInput))[0]?.part.dataBase64, "AAAA");
    media = new Uint8Array([1, 2, 3]);
    assertEquals(await read(toolInput), []);
    padding = "x".repeat(2048);
    await assertRejects(() => read(input), OperationFailure);
    media = new Uint8Array(3);
    version = "2.5.1";
    await register();
    sessionID = undefined;
    assertEquals((await read(toolInput))[0]?.part.dataBase64, "AAAA");
    sessionID = "ses_other";
    assertEquals(await read(toolInput), []);
    version = "2.2.7";
    await register();
    sessionID = undefined;
    const beforeUnproven = requests.length;
    assertEquals(
      (await read(toolInput))[0]?.part.dataBase64,
      "AAAA",
      "the scoped GET and matching ID prove ownership without a version pin",
    );
    assertEquals(requests.slice(beforeUnproven), [
      "/api/session/ses_one/message/msg_reply",
      `/api/experimental/media/${hash}`,
    ]);
    sessionID = "ses_other";
    assertEquals(await read(toolInput), []);
    sessionID = "ses_one";
    assertEquals((await read(toolInput))[0]?.part.dataBase64, "AAAA");
  } finally {
    await sink.close();
    await server.shutdown();
  }
});

Deno.test("V2 native attachment identity resolves before and after inbox promotion", () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE session_inbox(id TEXT,session_id TEXT,type TEXT,payload TEXT);
    CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,data TEXT);
  `);
  const payload = JSON.stringify({
    files: [{
      name: "queue.png",
      mime: "image/png",
      data: "AAAA",
      source: { type: "inline" },
    }],
  });
  db.prepare(`INSERT INTO session_inbox VALUES('msg_inbox','ses_one','user',?)`)
    .run(payload);
  const ref = {
    sessionID: "opcv2-ses_one",
    messageID: "msg_inbox",
    partID: "file:0",
    maxBytes: 3,
  };
  const read = () => sqlImageAttachment(db, ref);
  assertEquals(read()[0]?.part.dataBase64, "AAAA");
  assertEquals(
    sqlImageAttachment(db, { ...ref, sessionID: "opcv2-ses_other" }),
    [],
  );
  db.exec(`BEGIN;
    INSERT INTO session_message SELECT * FROM session_inbox;
    DELETE FROM session_inbox;
    COMMIT;
  `);
  assertEquals(read()[0]?.part.dataBase64, "AAAA");
});

Deno.test("V2 whole-history digest owns API image backfill, message sweep and session deletion", async () => {
  using db = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    db.exec(await Deno.readTextFile(migration.sql));
  }
  let rows: Record<string, unknown>[] = [
    {
      id: "prompt",
      type: "user",
      time: { created: 1 },
      text: "Old screenshot",
      files: [{ name: "old.png", mime: "image/png", data: "AAAA" }],
    },
    {
      id: "reply",
      type: "assistant",
      model: { providerID: "fake", id: "scripted" },
      agent: "build",
      time: { created: 2, completed: 3 },
      content: [{
        id: "tool_1",
        type: "tool",
        name: "read",
        state: {
          content: [{
            type: "file",
            name: "read.png",
            mime: "image/png",
            uri: "data:image/png;base64,AAAA",
          }],
        },
      }],
    },
  ];
  const api = {
    session: {
      get: () =>
        Promise.resolve({
          id: "ses_one",
          projectID: "p",
          location: { directory: "/repo" },
          time: { created: 1, updated: 3 },
        }),
    },
    message: { list: () => Promise.resolve({ data: rows, cursor: {} }) },
  };
  const client = {
    service: { pid: 1 },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  let saved: ReturnType<V2DigestStorage["read"]>;
  const requested: string[] = [];
  const sink = new OpencodeV2TranscriptDigestSink(
    cfg().digest,
    {
      sql: db,
      read: () => saved,
      turn: () => undefined,
      known: () => [],
      transaction: (run) => run(),
      write: (metadata, delta) => {
        saved = { metadata, summary: delta.summary, deleted: delta.deleted };
      },
      publish() {},
      diagnostic(_id, error) {
        throw error;
      },
    },
    { requestTranscript: (id) => requested.push(id) },
    {
      prepare: () => Promise.resolve({ client }),
      native: () => undefined,
      check: (signal) => signal.throwIfAborted(),
    },
  );
  const query = { id: "opcv2-ses_one", source: "attached" as const, limit: 12 },
    signal = new AbortController().signal;
  const scan = async () => {
    let cursor: Awaited<ReturnType<typeof sink.step>>;
    do {
      cursor = await sink.step(
        {
          sessionID: query.id,
          provider: sink.identity,
          updated: 3,
          revision: 0,
          ...(cursor ? { cursor } : {}),
        },
        { rows: 20, until: Infinity },
        signal,
      );
    } while (cursor);
  };
  try {
    assertEquals(
      (await sink.readers["images.list"]!(query, signal)).complete,
      false,
    );
    assertEquals(requested, [query.id]);
    await scan();
    assertEquals(
      (await sink.readers["images.list"]!(query, signal)).items.map((i) =>
        i.name
      ),
      ["old.png"],
    );
    assertEquals(
      (await sink.readers["images.list"]!({ ...query, source: "tool" }, signal))
        .items.map((i) => i.partID),
      ["tool:tool_1:0"],
    );
    assertEquals(
      JSON.stringify(db.prepare("SELECT * FROM opcv2_transcript_header").all())
        .includes("AAAA"),
      false,
    );
    rows = rows.filter((row) => row.id !== "prompt");
    sink.invalidate(query.id, 4);
    await scan();
    assertEquals((await sink.readers["images.list"]!(query, signal)).count, 0);
    await sink.deleted(0, query.id, 5);
    assertEquals(
      (await sink.readers["images.list"]!({ ...query, source: "tool" }, signal))
        .count,
      0,
    );
  } finally {
    await sink.close();
  }
});

Deno.test("V2 image projection upgrades and reopens an existing digest", async () => {
  using db = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    if (migration.version === 9) {
      db.exec(
        `INSERT INTO opcv2_transcript_scan(session_id,complete,exhausted,source)
        VALUES ('opcv2-ses_one',1,1,'native');
        INSERT INTO opcv2_transcript_header VALUES ('opcv2-ses_one','prompt',1,'user',NULL,'{}',1);`,
      );
    }
    db.exec(await Deno.readTextFile(migration.sql));
  }
  assertEquals(
    db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='opcv2_transcript_image'",
    )
      .get()?.name,
    "opcv2_transcript_image",
  );
  assertEquals(
    db.prepare("SELECT count(*) AS n FROM opcv2_transcript_header").get()?.n,
    1,
  );
  const row = db.prepare(
    "SELECT complete,exhausted,source FROM opcv2_transcript_scan",
  ).get();
  assertEquals([row?.complete, row?.exhausted, row?.source], [0, 0, null]);
});

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

Deno.test("V2 URI scheme boundaries preserve local media-prefixed paths across SQL and API facts", () => {
  using native = new DatabaseSync(":memory:");
  native.exec(
    "CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT); CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT);",
  );
  const paths = [
    "media/screenshot.png",
    "media-preview.png",
    "MEDIA/screenshot.png",
    "https://example.test/media/image.png",
    "data:image/png;base64,AAAA",
    "media:" + "a".repeat(64),
  ];
  const raw = {
    id: "reply",
    type: "assistant",
    agent: "build",
    content: [{
      id: "tool_1",
      type: "tool",
      name: "read",
      state: {
        content: paths.map((uri) => ({
          type: "file",
          name: "image.png",
          mime: "image/png",
          uri,
        })),
      },
    }],
  } as Parameters<typeof nativeImageFacts>[0];
  native.prepare(
    "INSERT INTO session_message VALUES('reply','ses_one','assistant',1,1,?)",
  ).run(JSON.stringify(raw));
  const facts = sqlImageFacts(native, "opcv2-ses_one", ["reply"]).get("reply")!;
  assertEquals(facts, nativeImageFacts(raw));
  assertEquals(facts.map((fact) => fact.path), [
    ...paths.slice(0, 4),
    undefined,
    undefined,
  ]);
});
for (const blobs of [false, true]) {
  Deno.test(`V2 image read facts and exact bytes with media_blob=${blobs}`, async () => {
    using native = new DatabaseSync(":memory:");
    using digest = new DatabaseSync(":memory:");
    native.exec(
      `CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
      CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT);`,
    );
    const bytes = decodeBase64(png),
      hash = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (x) => x.toString(16).padStart(2, "0"),
      ).join("");
    if (blobs) {
      native.exec(
        `CREATE TABLE blob(hash TEXT PRIMARY KEY,bytes INTEGER,data BLOB);
        CREATE TABLE blob_ref(session_id TEXT,message_id TEXT,hash TEXT);`,
      );
      native.prepare("INSERT INTO blob VALUES(?,?,?)").run(
        hash,
        bytes.length,
        bytes,
      );
      native.prepare(
        "INSERT INTO blob_ref VALUES('ses_one','read',?),('ses_one','user',?)",
      ).run(hash, hash);
    }
    for (const migration of opencodeV2DigestMigrations.migrations) {
      digest.exec(await Deno.readTextFile(migration.sql));
    }
    const uri = blobs ? `media:${hash}` : `data:image/png;base64,${png}`;
    const promptText = "Screenshot context. ".repeat(20);
    const part = {
      id: "tool_1",
      type: "tool",
      name: "read",
      state: {
        status: "completed",
        content: [
          { type: "text", text: "Image read successfully" },
          { type: "file", name: "/gone/report.png", uri, mime: "image/png" },
          { type: "file", name: "/gone/crop.png", uri, mime: "image/png" },
        ],
      },
    };
    const put = native.prepare(
      "INSERT INTO session_message VALUES(?,'ses_one',?,?,?,?)",
    );
    put.run(
      "user",
      "user",
      1,
      1,
      JSON.stringify({
        text: promptText,
        files: [
          {
            name: "paste.png",
            mime: "image/png",
            ...(blobs ? { uri } : { data: png }),
          },
          { name: "note.txt", mime: "text/plain", data: "dead" },
        ],
      }),
    );
    put.run(
      "read",
      "assistant",
      2,
      2,
      JSON.stringify({ agent: "build", content: blobs ? [] : [part] }),
    );
    if (blobs) {
      native.prepare(
        "INSERT INTO session_part VALUES('read','ses_one',0,'tool','call',?)",
      ).run(JSON.stringify(part));
    }
    const id = "opcv2-ses_one",
      facts = sqlImageFacts(native, id, ["read", "user"]);
    const images = new DigestImages(digest, "opcv2_transcript_image");
    images.replace(id, 1, [
      { id: "read", created: 2, seq: 2, images: facts.get("read") },
      { id: "user", created: 1, seq: 1, images: facts.get("user") },
    ]);
    const query = { id, source: "tool" as const, limit: 1 };
    const first = images.page(query, false);
    assertEquals([first.count, first.complete, first.items[0].name], [
      2,
      false,
      "crop.png",
    ]);
    assertEquals(
      images.page({ ...query, before: first.next }, true).items[0].name,
      "report.png",
    );
    assertEquals(images.page({ ...query, filter: "REPORT" }, true).count, 1);
    assertEquals(
      images.page({ ...query, source: "attached" }, true).items.map((
        item,
      ) => [item.name, item.size]),
      [["paste.png", bytes.length]],
    );
    assertEquals(
      images.page({ ...query, source: "attached" }, true).items[0].text,
      promptText.slice(0, 200),
    );
    const rows = JSON.stringify(
      digest.prepare("SELECT * FROM opcv2_transcript_image").all(),
    );
    assertEquals([
      rows.includes("data:"),
      rows.includes("media:"),
      rows.includes(png),
      rows.includes(hash),
      rows.includes(promptText),
    ], [false, false, false, false, false]);
    for (const [messageID, refs] of facts) {
      for (const { partID } of refs) {
        const input = { sessionID: id, messageID, partID, maxBytes: 10000 };
        assertEquals(sqlImageAttachment(native, input)[0].part.dataBase64, png);
        assertEquals(
          sqlImageAttachment(native, {
            ...input,
            sessionID: "opcv2-ses_other",
          }),
          [],
        );
      }
    }
    if (blobs) {
      const corrupt = bytes.slice();
      corrupt[corrupt.length - 1] ^= 1;
      native.prepare("UPDATE blob SET data=? WHERE hash=?").run(corrupt, hash);
      assertEquals(
        sqlImageAttachment(native, {
          sessionID: id,
          messageID: "read",
          partID: "tool:tool_1:1",
          maxBytes: 10000,
        }),
        [],
      );
    }
    images.remove(id, ["read"]);
    assertEquals(images.page(query, true).count, 0);
    images.remove(id);
    assertEquals(images.page({ ...query, source: "attached" }, true).count, 0);
  });
}
