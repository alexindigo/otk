// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type FileFact,
  type InlineImageFact,
  MAX_STAT_PATHS,
} from "@otk/protocol";
import {
  createFileFacts,
  shouldRevalidateFileStatOnRootChange,
} from "../file-facts.ts";
import { RequestFailure } from "../failures.ts";

const found = (path: string): FileFact => ({
  path,
  status: "file",
  resolved: `/${path}`,
  size: 0,
  preview: "text",
});
const absent = (path: string): FileFact => ({ path, status: "absent" });
const picture = (path: string): InlineImageFact => ({
  path,
  status: "image",
  resolved: `/${path}`,
  name: path,
  size: 32,
  mime: "image/png",
  width: 2,
  height: 3,
});

Deno.test("imperative file resolution shares leased batches, cached facts and shutdown settlement", async () => {
  const f = fixture();
  const lease = f.facts.fact("s", "a");
  const resolved = f.facts.resolve("s", "a");
  await f.flush();
  assertEquals(await resolved, found("a"));
  assertEquals(lease(), found("a"));
  assertEquals(await f.facts.resolve("s", "a"), found("a"));
  assertEquals(f.calls, [{ sessionID: "s", paths: ["a"] }]);
  lease.release();
  const pending = f.facts.resolve("s", "b");
  f.facts.stop();
  assertEquals(await pending, undefined);
});
function fixture() {
  let now = 0;
  let answer = (paths: string[]) => paths.map(found);
  const calls: { sessionID: string; paths: string[] }[] = [];
  const imageCalls: { sessionID: string; paths: string[] }[] = [];
  let imageAnswer = (paths: string[]) => paths.map(picture);
  const queue = new Set<() => void>();
  const diagnostics: unknown[] = [];
  const facts = createFileFacts({
    call(_method, params) {
      calls.push(params);
      return Promise.resolve().then(() => answer(params.paths));
    },
  }, {
    now: () => now,
    schedule(run) {
      queue.add(run);
      return () => queue.delete(run);
    },
  }, {
    diagnostic: (cause) => diagnostics.push(cause),
    images: {
      call(method, params) {
        assertEquals(method, "file.images");
        imageCalls.push(params);
        return Promise.resolve().then(() => imageAnswer(params.paths));
      },
    },
  });
  return {
    facts,
    calls,
    imageCalls,
    images(fn: typeof imageAnswer) {
      imageAnswer = fn;
    },
    diagnostics,
    advance(ms: number) {
      now += ms;
    },
    answer(fn: typeof answer) {
      answer = fn;
    },
    async flush() {
      const work = [...queue];
      queue.clear();
      for (const run of work) run();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

Deno.test("facts batch one task, deduplicate consumers, and separate sessions", async () => {
  const f = fixture();
  const get = f.facts.fact("one", "0");
  for (let p = 0; p <= MAX_STAT_PATHS; p++) f.facts.fact("one", String(p));
  f.facts.fact("two", "0");
  assertEquals(get(), undefined);
  await f.flush();
  assertEquals(f.calls.map((c) => [c.sessionID, c.paths.length]), [
    ["one", MAX_STAT_PATHS],
    ["one", 1],
    ["two", 1],
  ]);
  assertEquals(get(), found("0"));
});
Deno.test("resolve waits for an expired leased absent fact to refresh to a new file", async () => {
  const f = fixture();
  f.answer((paths) => paths.map(absent));
  const lease = f.facts.fact("s", "created.md");
  try {
    await f.flush();
    assertEquals(lease(), absent("created.md"));
    f.advance(10_001);
    f.answer((paths) => paths.map(found));
    let settled = false;
    const refreshed = f.facts.resolve("s", "created.md").then((fact) => {
      settled = true;
      return fact;
    });
    await Promise.resolve();
    assertEquals(settled, false);
    const flushing = f.flush();
    const joined = f.facts.resolve("s", "created.md");
    await flushing;
    assertEquals(await refreshed, found("created.md"));
    assertEquals(await joined, found("created.md"));
    assertEquals(f.calls.length, 2);
  } finally {
    lease.release();
    f.facts.stop();
  }
});

Deno.test("image facts share demand batches but keep independent TTLs and failure state", async () => {
  const f = fixture();
  const current = f.facts.image("s", "a");
  for (let i = 0; i < MAX_STAT_PATHS; i++) f.facts.image("s", String(i));
  f.facts.fact("s", "a");
  await f.flush();
  assertEquals(f.imageCalls.map((call) => call.paths.length), [64, 1]);
  assertEquals(f.calls.length, 1);
  assertEquals(current(), picture("a"));
  f.facts.imageFailed("s", "a");
  f.facts.imageFailed("s", "a");
  await f.flush();
  assertEquals(current(), { status: "unavailable", reason: "load-failed" });
  assertEquals(f.imageCalls.length, 3);
  f.advance(9_999);
  f.facts.image("s", "a");
  f.facts.image("s", "1");
  await f.flush();
  assertEquals(f.imageCalls.length, 3);
  f.advance(1);
  f.facts.image("s", "a");
  await f.flush();
  assertEquals(current(), picture("a"));
  f.advance(50_000);
  f.facts.image("s", "1");
  f.facts.image("s", "a");
  await f.flush();
  assertEquals(f.imageCalls.at(-1)?.paths, ["1"]);
});

Deno.test("image timeouts are not cached and old servers disable only file.images", async () => {
  const f = fixture();
  f.images((paths) => paths.map((path) => ({ path, status: "unknown" })));
  const lease = f.facts.image("s", "a");
  await f.flush();
  assertEquals(lease(), undefined);
  f.images(() => {
    throw new RequestFailure({
      code: "method",
      retry: "none",
      diagnosticID: "old",
    });
  });
  f.facts.image("s", "a");
  await f.flush();
  assertEquals(lease(), { status: "unavailable", reason: "unsupported" });
  assertEquals(f.facts.image("s", "b")(), lease());
  const stat = f.facts.fact("s", "a");
  await f.flush();
  assertEquals(stat(), found("a"));
  assertEquals(f.imageCalls.length, 2);
});

Deno.test("facts expire on demand, invalidate mounted consumers, and stop", async () => {
  const f = fixture();
  f.answer((paths) =>
    paths.map((path) => path === "n" ? absent(path) : found(path))
  );
  const positive = f.facts.fact("s", "p"), negative = f.facts.fact("s", "n");
  await f.flush();
  f.advance(10_000);
  assertEquals(negative(), absent("n"));
  f.facts.fact("s", "p");
  f.facts.fact("s", "n");
  await f.flush();
  assertEquals(f.calls[1].paths, ["n"]);
  f.advance(50_000);
  assertEquals(positive(), found("p"));
  f.facts.fact("s", "p");
  await f.flush();
  assertEquals(f.calls[2].paths, ["p"]);
  f.facts.invalidate("s", "p");
  assertEquals(positive(), undefined);
  await f.flush();
  assertEquals(f.calls[3].paths, ["p"]);
  f.facts.fact("s", "not-sent");
  f.facts.stop();
  await f.flush();
  assertEquals(f.calls.length, 4);
  assertEquals(positive(), undefined);
});

Deno.test("facts retain only 1024 results, least recently used first", async () => {
  const f = fixture();
  for (let i = 0; i < 1024; i++) f.facts.fact("s", String(i)).release();
  await f.flush();
  assertEquals(f.facts.fact("s", "0")(), found("0"));
  f.facts.fact("s", "new").release();
  await f.flush();
  assertEquals(f.facts.fact("s", "0")(), found("0"));
  assertEquals(f.facts.fact("s", "1")(), undefined);
  await f.flush();
  assertEquals(f.calls.at(-1)?.paths, ["1"]);
});

Deno.test("unknown and transport failures stay quiet and can be redemanded; method failure disables the owner", async () => {
  const f = fixture();
  f.answer((paths) => paths.map((path) => ({ path, status: "unknown" })));
  const get = f.facts.fact("s", "p");
  await f.flush();
  assertEquals(get(), undefined);
  f.answer(() => {
    throw new Error("socket offline");
  });
  f.facts.fact("s", "p");
  await f.flush();
  assertEquals(get(), undefined);
  assertEquals(f.diagnostics.length, 2);
  f.answer(() => {
    throw new RequestFailure({
      code: "method",
      retry: "none",
      diagnosticID: "old-sidecar",
    });
  });
  f.facts.fact("s", "p");
  await f.flush();
  assertEquals(f.facts.supported(), false);
  f.facts.fact("s", "another");
  await f.flush();
  assertEquals(f.calls.length, 3);
});

Deno.test("invalidateRoots re-fetches outside/missing images and none/absent stats without re-fetching loaded images", async () => {
  const f = fixture();
  let imageAllowed = false;
  let statPreview: "none" | "image" = "none";
  f.images((paths) =>
    paths.map((path) =>
      path === "good.png" || imageAllowed
        ? picture(path)
        : { path, status: "unavailable", reason: "outside" }
    )
  );
  f.answer((paths) =>
    paths.map((path) =>
      path === "ready.txt" ? found(path) : {
        path,
        status: "file",
        resolved: `/${path}`,
        size: 10,
        preview: statPreview,
      }
    )
  );

  const loadedImg = f.facts.image("s", "good.png");
  const blockedImg = f.facts.image("s", "outside.png");
  const readyStat = f.facts.fact("s", "ready.txt");
  const blockedStat = f.facts.fact("s", "outside.png");
  await f.flush();

  assertEquals(loadedImg()?.status, "image");
  assertEquals(blockedImg(), {
    path: "outside.png",
    status: "unavailable",
    reason: "outside",
  });
  assertEquals(readyStat()?.status, "file");
  assertEquals(
    blockedStat()?.status === "file" ? blockedStat() : undefined,
    {
      path: "outside.png",
      status: "file",
      resolved: "/outside.png",
      size: 10,
      preview: "none",
    },
  );
  assertEquals(f.imageCalls.length, 1);
  assertEquals(f.calls.length, 1);

  imageAllowed = true;
  statPreview = "image";
  f.facts.invalidateRoots();
  await f.flush();

  assertEquals(f.imageCalls, [
    { sessionID: "s", paths: ["good.png", "outside.png"] },
    { sessionID: "s", paths: ["outside.png"] },
  ]);
  assertEquals(f.calls, [
    { sessionID: "s", paths: ["ready.txt", "outside.png"] },
    { sessionID: "s", paths: ["outside.png"] },
  ]);
  assertEquals(loadedImg()?.status, "image");
  assertEquals(blockedImg()?.status, "image");
  const refreshedStat = blockedStat();
  assertEquals(
    refreshedStat?.status === "file" ? refreshedStat.preview : undefined,
    "image",
  );

  loadedImg.release();
  blockedImg.release();
  readyStat.release();
  blockedStat.release();
});

Deno.test("shouldRevalidateFileStatOnRootChange covers absent, outside, and non-previewable files", () => {
  assertEquals(
    shouldRevalidateFileStatOnRootChange({ path: "a", status: "absent" }),
    true,
  );
  assertEquals(
    shouldRevalidateFileStatOnRootChange({ path: "a", status: "unknown" }),
    false,
  );
  assertEquals(
    shouldRevalidateFileStatOnRootChange({
      path: "dir",
      status: "directory",
      resolved: "/dir",
      size: 0,
      preview: "none",
    }),
    false,
  );
  assertEquals(
    shouldRevalidateFileStatOnRootChange({
      path: "ok.txt",
      status: "file",
      resolved: "/ok.txt",
      size: 10,
      preview: "text",
    }),
    false,
  );
  assertEquals(
    shouldRevalidateFileStatOnRootChange({
      path: "ok.png",
      status: "file",
      resolved: "/ok.png",
      size: 10,
      preview: "image",
    }),
    false,
  );
  assertEquals(
    shouldRevalidateFileStatOnRootChange({
      path: "inside.pdf",
      status: "file",
      resolved: "/inside.pdf",
      size: 10,
      preview: "none",
    }),
    true,
  );
  assertEquals(
    shouldRevalidateFileStatOnRootChange({
      path: "outside.pdf",
      status: "file",
      resolved: "/outside.pdf",
      size: 10,
      preview: "none",
      outside: true,
      grantFolder: "/",
    }),
    true,
  );
  assertEquals(
    shouldRevalidateFileStatOnRootChange({
      path: "outside.txt",
      status: "file",
      resolved: "/outside.txt",
      size: 10,
      preview: "text",
      outside: true,
    }),
    true,
  );
});

Deno.test("invalidateRoots refreshes outside PDF and text stats to clear outside and grantFolder without refetching allowed stats", async () => {
  const f = fixture();
  let granted = false;
  f.answer((paths) =>
    paths.map((path) => {
      if (path === "inside.txt") return found(path);
      if (path === "outside.pdf") {
        return granted
          ? {
            path,
            status: "file",
            resolved: "/Downloads/outside.pdf",
            size: 100,
            preview: "none",
          }
          : {
            path,
            status: "file",
            resolved: "/Downloads/outside.pdf",
            size: 100,
            preview: "none",
            outside: true,
            grantFolder: "/Downloads",
          };
      }
      return granted
        ? {
          path,
          status: "file",
          resolved: "/Downloads/outside.md",
          size: 20,
          preview: "text",
        }
        : {
          path,
          status: "file",
          resolved: "/Downloads/outside.md",
          size: 20,
          preview: "none",
          outside: true,
          grantFolder: "/Downloads",
        };
    })
  );

  const inside = f.facts.fact("s", "inside.txt");
  const outsidePdf = f.facts.fact("s", "outside.pdf");
  const outsideText = f.facts.fact("s", "outside.md");
  await f.flush();

  assertEquals(outsidePdf(), {
    path: "outside.pdf",
    status: "file",
    resolved: "/Downloads/outside.pdf",
    size: 100,
    preview: "none",
    outside: true,
    grantFolder: "/Downloads",
  });
  assertEquals(outsideText(), {
    path: "outside.md",
    status: "file",
    resolved: "/Downloads/outside.md",
    size: 20,
    preview: "none",
    outside: true,
    grantFolder: "/Downloads",
  });

  granted = true;
  f.facts.invalidateRoots();
  await f.flush();

  assertEquals(f.calls, [
    { sessionID: "s", paths: ["inside.txt", "outside.pdf", "outside.md"] },
    { sessionID: "s", paths: ["outside.pdf", "outside.md"] },
  ]);
  assertEquals(outsidePdf(), {
    path: "outside.pdf",
    status: "file",
    resolved: "/Downloads/outside.pdf",
    size: 100,
    preview: "none",
  });
  assertEquals(outsideText(), {
    path: "outside.md",
    status: "file",
    resolved: "/Downloads/outside.md",
    size: 20,
    preview: "text",
  });

  inside.release();
  outsidePdf.release();
  outsideText.release();
});
