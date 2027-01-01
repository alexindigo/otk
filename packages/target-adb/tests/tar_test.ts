// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { validateAdbTar } from "../tar.ts";

function header(
  name: string,
  type: number,
  size: number,
  linkname = "",
  prefix = "",
): Uint8Array {
  const bytes = new Uint8Array(512);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode(name), 0);
  bytes.set(encoder.encode("0000644\0"), 100);
  bytes.set(encoder.encode("0000000\0"), 108);
  bytes.set(encoder.encode("0000000\0"), 116);
  bytes.set(encoder.encode(size.toString(8).padStart(11, "0") + "\0"), 124);
  bytes.set(encoder.encode("00000000000\0"), 136);
  bytes.fill(32, 148, 156);
  bytes[156] = type;
  bytes.set(encoder.encode(linkname), 157);
  bytes.set(encoder.encode("ustar\0"), 257);
  bytes.set(encoder.encode("00"), 263);
  bytes.set(encoder.encode(prefix), 345);
  const checksum = bytes.reduce((sum, byte) => sum + byte, 0);
  bytes.set(encoder.encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148);
  return bytes;
}

async function validateBlocks(...blocks: Uint8Array[]): Promise<Uint8Array> {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      blocks.forEach((block) => c.enqueue(block));
      c.close();
    },
  });
  return new Uint8Array(
    await new Response(stream.pipeThrough(validateAdbTar())).arrayBuffer(),
  );
}

Deno.test("tar regular entries cannot carry Toybox hard-link targets, regardless of type flag or size", async () => {
  for (const type of [0, 48]) {
    for (const link of ["/data/local/tmp/private", "../../private"]) {
      await assertRejects(() =>
        validateBlocks(header("file", type, 0, link), new Uint8Array(1024))
      );
      await assertRejects(() =>
        validateBlocks(
          header("file", type, 512, link),
          header("hidden", 50, 0, "../escape"),
          new Uint8Array(1024),
        )
      );
    }
  }
});

Deno.test("tar directories cannot hide unvalidated headers inside a declared payload", async () => {
  for (
    const [name, type] of [["dir", 53], ["dir/", 48], ["dir/", 0]] as const
  ) {
    await assertRejects(() =>
      validateBlocks(
        header(name, type, 512),
        header("hidden", 50, 0, "../escape"),
        new Uint8Array(1024),
      )
    );
  }
  assertEquals(
    (await validateBlocks(header("dir", 53, 0), new Uint8Array(1024))).length,
    1536,
  );
  await assertRejects(
    () => validateBlocks(header("", 48, 512, "", "directory")),
    Error,
    "directories cannot have payload",
  );
});

function paxPath(path: string): Uint8Array {
  return paxRecord("path", path);
}

function paxRecord(key: string, value: string): Uint8Array {
  const encoder = new TextEncoder();
  const body = ` ${key}=${value}\n`;
  let size = encoder.encode(body).length + 1;
  while (String(size).length + encoder.encode(body).length !== size) {
    size = String(size).length + encoder.encode(body).length;
  }
  return encoder.encode(`${size}${body}`);
}

function paxHeader(...records: Uint8Array[]): Uint8Array[] {
  const size = records.reduce((total, record) => total + record.length, 0);
  const padded = new Uint8Array(Math.ceil(size / 512) * 512);
  let offset = 0;
  for (const record of records) {
    padded.set(record, offset);
    offset += record.length;
  }
  return [header("metadata", 120, size), padded];
}

Deno.test("tar PAX without path cannot inherit an earlier header path and hide a directory payload", async () => {
  await assertRejects(
    () =>
      validateBlocks(
        ...paxHeader(paxPath("ordinary-file")),
        ...paxHeader(paxRecord("mtime", "0")),
        header("dir/", 48, 512),
        header("hidden", 50, 0, "../escape"),
      ),
    Error,
    "directories cannot have payload",
  );
});

Deno.test("tar PAX duplicate paths cannot mask a directory payload", async () => {
  await assertRejects(
    () =>
      validateBlocks(
        ...paxHeader(paxPath("dir/"), paxPath("ordinary-file")),
        header("dir/", 48, 512),
        header("hidden", 50, 0, "../escape"),
      ),
    Error,
    "Duplicate tar PAX path",
  );
});

Deno.test("tar PAX accepts one path, no path and separate valid extended headers", async () => {
  for (
    const metadata of [
      paxHeader(paxPath("file")),
      paxHeader(paxRecord("mtime", "0")),
      [...paxHeader(paxPath("old/")), ...paxHeader(paxPath("file"))],
      [...paxHeader(paxPath("old/")), ...paxHeader(paxRecord("mtime", "0"))],
    ]
  ) {
    const blocks = [...metadata, header("file", 48, 0), new Uint8Array(1024)];
    assertEquals(
      (await validateBlocks(...blocks)).length,
      blocks.reduce((sum, b) => sum + b.length, 0),
    );
  }
});

Deno.test("tar PAX path overrides retain directory payload validation and reset after one entry", async () => {
  const payload = paxPath("dir/");
  const padded = new Uint8Array(512);
  padded.set(payload);
  for (const type of [0, 48]) {
    await assertRejects(
      () =>
        validateBlocks(
          header("metadata", 120, payload.length),
          padded,
          header("ordinary-name", type, 512),
          header("hidden", 50, 0, "../escape"),
        ),
      Error,
      "directories cannot have payload",
    );
    const valid = await validateBlocks(
      header("metadata", 120, payload.length),
      padded,
      header("ordinary-name", type, 0),
      header("file", 48, 512),
      new Uint8Array(512),
      new Uint8Array(1024),
    );
    assertEquals(valid.length, 3584);
  }
  for (const type of [53, 120]) {
    await assertRejects(
      () => validateBlocks(header("entry", type, 0, "target")),
      Error,
      "link targets",
    );
  }
});
