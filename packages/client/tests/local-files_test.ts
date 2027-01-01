// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { canOpenLocalFileInNewTab, localFileUrl } from "@otk/client";

Deno.test("local file URLs preserve the owning sidecar API base and encode paths", () => {
  for (
    const api of [
      "https://app.test/api/",
      "https://peer.test/sidecars/box/api/",
    ]
  ) {
    const url = new URL(localFileUrl({
      api: new URL(api),
      sessionID: "tstv1-fixture",
      path: "notes/a #?%.md",
    }));
    assertEquals(url.origin + url.pathname, api + "local-file");
    assertEquals([...url.searchParams], [
      ["session", "tstv1-fixture"],
      ["path", "notes/a #?%.md"],
    ]);
  }
});

Deno.test("localFileUrl emits one canonical /api/local-file route with optional query and hash", () => {
  const api = new URL("https://peer.test/sidecars/box/api/");

  const withHash = new URL(localFileUrl({
    api,
    sessionID: "tstv1-fixture",
    path: "atmosphera-keyboard.html",
    hash: "#ja",
  }));
  assertEquals(
    withHash.origin + withHash.pathname,
    "https://peer.test/sidecars/box/api/local-file",
  );
  assertEquals([...withHash.searchParams], [
    ["session", "tstv1-fixture"],
    ["path", "atmosphera-keyboard.html"],
  ]);
  assertEquals(withHash.hash, "#ja");

  const withQueryAndHash = new URL(localFileUrl({
    api,
    sessionID: "tstv1-fixture",
    path: "atmosphera-keyboard.html",
    search: "?lang=ja",
    hash: "#ja",
  }));
  assertEquals([...withQueryAndHash.searchParams], [
    ["session", "tstv1-fixture"],
    ["path", "atmosphera-keyboard.html"],
    ["query", "lang=ja"],
  ]);
  assertEquals(withQueryAndHash.hash, "#ja");

  const withRawQuery = new URL(localFileUrl({
    api,
    sessionID: "tstv1-fixture",
    path: "atmosphera-keyboard.html",
    search: "?raw=1",
    hash: "#ja",
  }));
  assertEquals([...withRawQuery.searchParams], [
    ["session", "tstv1-fixture"],
    ["path", "atmosphera-keyboard.html"],
    ["query", "raw=1"],
  ]);
  assertEquals(withRawQuery.hash, "#ja");

  const bareAndControl = new URL(localFileUrl({
    api,
    sessionID: "tstv1-fixture",
    path: "page.html",
    search: "?",
    hash: "#",
  }));
  assertEquals([...bareAndControl.searchParams], [
    ["session", "tstv1-fixture"],
    ["path", "page.html"],
  ]);
  assertEquals(bareAndControl.hash, "");

  const controlRejected = new URL(localFileUrl({
    api,
    sessionID: "tstv1-fixture",
    path: "page.html",
    search: "?a=1\nb",
    hash: "#ja\0",
  }));
  assertEquals([...controlRejected.searchParams], [
    ["session", "tstv1-fixture"],
    ["path", "page.html"],
  ]);
  assertEquals(controlRejected.hash, "");
});

Deno.test("local file tab availability includes PDFs without preview and excludes directories or absent targets", () => {
  const base = {
    path: "a.pdf",
    resolved: "/work/a.pdf",
    size: 12,
    preview: "none" as const,
  };
  assertEquals(
    canOpenLocalFileInNewTab({
      sessionID: "tstv1-fixture",
      fact: { ...base, status: "file" },
    }),
    true,
  );
  assertEquals(
    canOpenLocalFileInNewTab({
      sessionID: "tstv1-fixture",
      fact: { ...base, status: "directory" },
    }),
    false,
  );
  assertEquals(canOpenLocalFileInNewTab({ sessionID: "tstv1-fixture" }), false);
  assertEquals(canOpenLocalFileInNewTab(), false);
  assertEquals(
    canOpenLocalFileInNewTab({
      sessionID: "invalid",
      fact: { ...base, status: "file" },
    }),
    false,
  );
});
