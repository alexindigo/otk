// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  allowFolderPlan,
  canOpenLocalFileInNewTab,
  fileAllowFolderItems,
  folderGrantChoices,
  formatGrantFolderDisplay,
  localFileUrl,
} from "@otk/client";

Deno.test("local file URL line targets override hashes on preview and new-tab URLs", () => {
  const target = {
    api: new URL("https://peer.test/sidecars/box/api/"),
    sessionID: "tstv1-fixture",
    path: "plan.md",
    hash: "#heading",
  };
  assertEquals(
    new URL(localFileUrl({ ...target, line: { start: 10, end: 12 } })).hash,
    "#L10-L12",
  );
  assertEquals(
    new URL(localFileUrl({ ...target, line: { start: 42, end: 42 } })).hash,
    "#L42",
  );
});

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
      fact: {
        ...base,
        status: "file",
        outside: true,
        grantFolder: "/home/u/Downloads",
      },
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

Deno.test("formatGrantFolderDisplay normalizes ~/ segments before popping filename and falls back safely", () => {
  assertEquals(
    formatGrantFolderDisplay("/home/u/Downloads", "~/Downloads/shot.png"),
    "~/Downloads",
  );
  assertEquals(
    formatGrantFolderDisplay("/home/u", "~/pic.png"),
    "~",
  );
  assertEquals(
    formatGrantFolderDisplay(
      "/home/u/other",
      "~/Downloads/../other/notes.md",
    ),
    "~/other",
  );
  assertEquals(
    formatGrantFolderDisplay("/home/u/Downloads", "~/Downloads/pic.png/."),
    "~/Downloads",
  );
  assertEquals(formatGrantFolderDisplay("/home", "~/"), "/home");
  assertEquals(formatGrantFolderDisplay("/home", "~/."), "/home");
  assertEquals(formatGrantFolderDisplay("/", "~/.."), "/");
  assertEquals(formatGrantFolderDisplay("/home", "~/a/.."), "/home");
  assertEquals(formatGrantFolderDisplay("/etc", "~/../../etc/hosts"), "/etc");
  assertEquals(
    formatGrantFolderDisplay("/home/u/other", "../secret.png"),
    "/home/u/other",
  );
  assertEquals(
    formatGrantFolderDisplay(
      "/home/u/Downloads",
      "file:///home/u/Downloads/a.md",
    ),
    "/home/u/Downloads",
  );
  assertEquals(
    formatGrantFolderDisplay("/var/data/other", "~/Downloads/shot.png"),
    "/var/data/other",
  );
  assertEquals(
    formatGrantFolderDisplay("/home/u/Downloads"),
    "/home/u/Downloads",
  );
});

Deno.test("folderGrantChoices lists all 4 scopes for files and images and gates program availability", () => {
  const filesNoProgram = folderGrantChoices({
    folder: "~/Downloads",
    projectName: "otk",
  });
  assertEquals(
    filesNoProgram.map((c) => [c.scope, c.label, c.programAvailable]),
    [
      ["session", "This session", true],
      ["project", "This project", true],
      ["program", "This program", false],
      ["all", "All sessions", true],
    ],
  );
  assertEquals(
    filesNoProgram[0].tooltip,
    "Allow files from ~/Downloads in this session.",
  );
  assertEquals(
    filesNoProgram[1].tooltip,
    "Allow files from ~/Downloads across otk.",
  );
  assertEquals(
    filesNoProgram[2].tooltip,
    "This project is not in a program.",
  );
  assertEquals(
    filesNoProgram[3].tooltip,
    "Allow files from ~/Downloads across all projects and sessions.",
  );

  const imagesWithProgram = folderGrantChoices({
    folder: "~/Downloads",
    projectName: "otk",
    programName: "Studio",
    subject: "images",
  });
  assertEquals(
    imagesWithProgram[0].tooltip,
    "Allow images from ~/Downloads in this session.",
  );
  assertEquals(imagesWithProgram[2], {
    scope: "program",
    label: "This program",
    tooltip: "Allow images from ~/Downloads across program Studio.",
    programAvailable: true,
  });
});

Deno.test("allowFolderPlan projects server grantFolder consistently for files and images", () => {
  assertEquals(
    allowFolderPlan({
      sidecarId: "local",
      sessionID: "invalid",
      path: "~/Downloads/a.md",
      grantFolder: "/home/u/Downloads",
      subject: "files",
    }),
    undefined,
  );
  assertEquals(
    allowFolderPlan({
      sidecarId: "local",
      sessionID: "tstv1-fixture",
      path: "~/Downloads/a.md",
      grantFolder: undefined,
      subject: "images",
    }),
    undefined,
  );

  const plan = allowFolderPlan({
    sidecarId: "remote",
    sessionID: "tstv1-fixture",
    path: "~/Downloads/a.png",
    grantFolder: "/home/u/Downloads",
    subject: "images",
    scopeInfo: { projectName: "otk", programName: "Studio" },
  });
  assertEquals(plan?.folder, "~/Downloads");
  assertEquals(
    plan?.choices.map((c) => [c.scope, c.menuTitle, c.args.programAvailable]),
    [
      ["session", "Allow folder: This session", true],
      ["project", "Allow folder: This project", true],
      ["program", "Allow folder: This program", true],
      ["all", "Allow folder: All sessions", true],
    ],
  );
  assertEquals(plan?.choices[2].args, {
    sidecarId: "remote",
    sessionID: "tstv1-fixture",
    path: "~/Downloads/a.png",
    scope: "program",
    programAvailable: true,
  });
});

Deno.test("fileAllowFolderItems emits 4 scoped items only for outside files with server grantFolder", () => {
  const baseTarget = {
    sidecarId: "local",
    sessionID: "tstv1-fixture",
    directory: "/work",
    mention: { path: "~/Downloads/notes.md" },
    fact: {
      path: "~/Downloads/notes.md",
      status: "file" as const,
      resolved: "/home/u/Downloads/notes.md",
      size: 42,
      preview: "none" as const,
      outside: true as const,
      grantFolder: "/home/u/Downloads",
    },
  };

  assertEquals(fileAllowFolderItems(undefined), []);
  assertEquals(
    fileAllowFolderItems({
      ...baseTarget,
      fact: { ...baseTarget.fact, status: "directory" },
    }),
    [],
  );
  assertEquals(
    fileAllowFolderItems({
      ...baseTarget,
      fact: {
        path: "notes.md",
        status: "file",
        resolved: "/work/notes.md",
        size: 42,
        preview: "text",
      },
    }),
    [],
  );
  assertEquals(
    fileAllowFolderItems({
      ...baseTarget,
      fact: {
        path: "outbound.png",
        status: "file",
        resolved: "/work/outbound.png",
        size: 42,
        preview: "none",
        outside: true,
      },
    }),
    [],
  );
  assertEquals(
    fileAllowFolderItems({ ...baseTarget, sessionID: "invalid" }),
    [],
  );

  const items = fileAllowFolderItems(
    baseTarget,
    (sidecarId, sessionID, directory) => {
      assertEquals([sidecarId, sessionID, directory], [
        "local",
        "tstv1-fixture",
        "/work",
      ]);
      return { projectName: "otk" };
    },
  );
  assertEquals(items.map((item) => [item.key, item.title]), [
    ["session", "Allow folder: This session"],
    ["project", "Allow folder: This project"],
    ["program", "Allow folder: This program"],
    ["all", "Allow folder: All sessions"],
  ]);
  assertEquals(
    items[0].tooltip,
    "Allow files from ~/Downloads in this session.",
  );
  assertEquals(items[2].args.programAvailable, false);
});
