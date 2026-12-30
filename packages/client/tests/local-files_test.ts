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
