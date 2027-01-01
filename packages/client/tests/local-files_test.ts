// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  canOpenLocalFileInNewTab,
  fileAllowFolderItems,
  folderGrantChoices,
  localFileUrl,
} from "@otk/client";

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

Deno.test("local file tab availability includes inside PDFs and excludes outside files, directories, or absent targets", () => {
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
      fact: { ...base, status: "file", outside: true },
    }),
    false,
  );
  assertEquals(
    canOpenLocalFileInNewTab({
      sessionID: "tstv1-fixture",
      fact: { ...base, status: "file", preview: "text", outside: true },
    }),
    false,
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

Deno.test("folderGrantChoices builds scoped labels and tooltips for files and images", () => {
  assertEquals(folderGrantChoices({ folder: "~/Downloads" }), [
    {
      scope: "session",
      label: "This session",
      tooltip: "Allow files from ~/Downloads in this session.",
      programAvailable: true,
    },
    {
      scope: "project",
      label: "This project",
      tooltip: "Allow files from ~/Downloads across this project.",
      programAvailable: true,
    },
    {
      scope: "program",
      label: "This program",
      tooltip: "This project is not in a program.",
      programAvailable: false,
    },
    {
      scope: "all",
      label: "All sessions",
      tooltip: "Allow files from ~/Downloads across all projects and sessions.",
      programAvailable: true,
    },
  ]);

  assertEquals(
    folderGrantChoices({
      folder: "/home/u/Downloads",
      projectName: "OTK",
      programName: "Core",
      subject: "images",
    }),
    [
      {
        scope: "session",
        label: "This session",
        tooltip: "Allow images from /home/u/Downloads in this session.",
        programAvailable: true,
      },
      {
        scope: "project",
        label: "This project",
        tooltip: "Allow images from /home/u/Downloads across OTK.",
        programAvailable: true,
      },
      {
        scope: "program",
        label: "This program",
        tooltip: "Allow images from /home/u/Downloads across program Core.",
        programAvailable: true,
      },
      {
        scope: "all",
        label: "All sessions",
        tooltip:
          "Allow images from /home/u/Downloads across all projects and sessions.",
        programAvailable: true,
      },
    ],
  );
});

Deno.test("fileAllowFolderItems projects scoped choices only for grantable outside files", () => {
  const outsideBase = {
    sidecarId: "local",
    sessionID: "tstv1-fixture",
    directory: "/work/app",
    fact: {
      path: "~/Downloads/notes.md",
      status: "file" as const,
      resolved: "/home/u/Downloads/notes.md",
      size: 42,
      preview: "none" as const,
      outside: true as const,
    },
  };

  const tildeItems = fileAllowFolderItems(
    { ...outsideBase, mention: { path: "~/Downloads/notes.md" } },
    () => ({ projectName: "OTK", programName: "Suite" }),
  );
  assertEquals(tildeItems.map((i) => [i.key, i.title, i.tooltip, i.args]), [
    [
      "session",
      "Allow folder: This session",
      "Allow files from ~/Downloads in this session.",
      {
        sidecarId: "local",
        sessionID: "tstv1-fixture",
        path: "~/Downloads/notes.md",
        scope: "session",
        programAvailable: true,
      },
    ],
    [
      "project",
      "Allow folder: This project",
      "Allow files from ~/Downloads across OTK.",
      {
        sidecarId: "local",
        sessionID: "tstv1-fixture",
        path: "~/Downloads/notes.md",
        scope: "project",
        programAvailable: true,
      },
    ],
    [
      "program",
      "Allow folder: This program",
      "Allow files from ~/Downloads across program Suite.",
      {
        sidecarId: "local",
        sessionID: "tstv1-fixture",
        path: "~/Downloads/notes.md",
        scope: "program",
        programAvailable: true,
      },
    ],
    [
      "all",
      "Allow folder: All sessions",
      "Allow files from ~/Downloads across all projects and sessions.",
      {
        sidecarId: "local",
        sessionID: "tstv1-fixture",
        path: "~/Downloads/notes.md",
        scope: "all",
        programAvailable: true,
      },
    ],
  ]);

  const absoluteItems = fileAllowFolderItems({
    ...outsideBase,
    mention: { path: "/home/u/Downloads/notes.md" },
  });
  assertEquals(
    absoluteItems[0]?.tooltip,
    "Allow files from /home/u/Downloads in this session.",
  );
  assertEquals(absoluteItems[2]?.args.programAvailable, false);

  const relativeItems = fileAllowFolderItems({
    ...outsideBase,
    mention: { path: "../other/notes.md" },
    fact: {
      ...outsideBase.fact,
      path: "../other/notes.md",
      resolved: "/work/other/notes.md",
    },
  });
  assertEquals(
    relativeItems[0]?.tooltip,
    "Allow files from /work/other in this session.",
  );
  assertEquals(relativeItems[0]?.args.path, "../other/notes.md");

  // Non-outside file, directory, invalid session ID, undefined, and root-level file return []
  assertEquals(
    fileAllowFolderItems({
      ...outsideBase,
      mention: { path: "notes.md" },
      fact: {
        path: "notes.md",
        status: "file",
        resolved: "/work/app/notes.md",
        size: 10,
        preview: "none",
      },
    }),
    [],
  );
  assertEquals(
    fileAllowFolderItems({
      ...outsideBase,
      mention: { path: "~/Downloads" },
      fact: {
        path: "~/Downloads",
        status: "directory",
        resolved: "/home/u/Downloads",
        size: 0,
        preview: "none",
        outside: true,
      },
    }),
    [],
  );
  assertEquals(
    fileAllowFolderItems({
      ...outsideBase,
      sessionID: "invalid",
      mention: { path: "~/Downloads/notes.md" },
    }),
    [],
  );
  assertEquals(fileAllowFolderItems(undefined), []);
  assertEquals(
    fileAllowFolderItems({
      ...outsideBase,
      mention: { path: "../secret.txt" },
      fact: {
        ...outsideBase.fact,
        path: "../secret.txt",
        resolved: "/secret.txt",
      },
    }),
    [],
  );
});
