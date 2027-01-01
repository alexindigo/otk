// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  CommandHub,
  type FileFacts,
  type SidecarConnection,
} from "@otk/client";
import {
  type FileTarget,
  type FolderScopeContext,
  registerFileCommands,
} from "../features/file-paths.tsx";

function fixture(scopeContext?: FolderScopeContext) {
  const commands = new CommandHub();
  const rpcCalls: { method: string; params: unknown }[] = [];
  let invalidated = 0;
  const connection = {
    base: new URL("https://app.test/api/"),
    state: { status: "connected", capabilities: { terminals: true } },
    rpc: {
      call(method: string, params: unknown) {
        rpcCalls.push({ method, params });
        return Promise.resolve({
          folder: "/home/u/Downloads",
          scope: "session",
          scopeID: "tstv1-fixture",
        });
      },
    },
    listen: () => () => {},
  } as unknown as SidecarConnection;
  const facts = {
    invalidate: () => {},
    invalidateRoots: () => {
      invalidated++;
    },
  } as unknown as FileFacts;
  const release = registerFileCommands(
    commands,
    () => connection,
    () => facts,
    scopeContext,
  );
  return {
    commands,
    rpcCalls,
    invalidated: () => invalidated,
    release,
  };
}

Deno.test("outside-root file links omit open/openTab, expose scoped Allow folder items, and grant via RPC", async () => {
  let scopeInfo: { projectName?: string; programName?: string } = {
    projectName: "OTK",
  };
  const f = fixture(() => scopeInfo);
  try {
    const outsideTarget: FileTarget = {
      sidecarId: "local",
      sessionID: "tstv1-fixture",
      directory: "/work/otk",
      mention: { raw: "~/Downloads/notes.md", path: "~/Downloads/notes.md" },
      fact: {
        path: "~/Downloads/notes.md",
        status: "file",
        resolved: "/home/u/Downloads/notes.md",
        size: 64,
        preview: "none",
        outside: true,
      },
    };
    const actions = f.commands.contextActions({
      kind: "file",
      data: outsideTarget,
    });
    assertEquals(
      actions.map((a) => ({
        id: a.id,
        title: a.title,
        group: a.group,
        unavailable: a.unavailable,
        tooltip: a.tooltip,
      })),
      [
        {
          id: "file.copyPath",
          title: "Copy path",
          group: undefined,
          unavailable: undefined,
          tooltip: undefined,
        },
        {
          id: "file.openFolder",
          title: "Open folder in terminal",
          group: undefined,
          unavailable: undefined,
          tooltip: undefined,
        },
        {
          id: "file.allowFolder",
          title: "Allow folder: This session",
          group: "allow-folder",
          unavailable: undefined,
          tooltip: "Allow files from ~/Downloads in this session.",
        },
        {
          id: "file.allowFolder",
          title: "Allow folder: This project",
          group: "allow-folder",
          unavailable: undefined,
          tooltip: "Allow files from ~/Downloads across OTK.",
        },
        {
          id: "file.allowFolder",
          title: "Allow folder: This program",
          group: "allow-folder",
          unavailable: "This project is not in a program",
          tooltip: "This project is not in a program.",
        },
        {
          id: "file.allowFolder",
          title: "Allow folder: All sessions",
          group: "allow-folder",
          unavailable: undefined,
          tooltip:
            "Allow files from ~/Downloads across all projects and sessions.",
        },
      ],
    );
    assertEquals(
      f.commands.availability("file.openTab", {}, outsideTarget),
      {
        available: false,
        hidden: true,
        reason: "Outside allowed folders",
      },
    );

    // When the project belongs to a program, This program becomes enabled with program tooltip.
    scopeInfo = { projectName: "OTK", programName: "Studio" };
    const withProgram = f.commands.contextActions({
      kind: "file",
      data: outsideTarget,
    });
    const programAction = withProgram.find((a) =>
      a.title === "Allow folder: This program"
    );
    assertEquals(programAction?.unavailable, undefined);
    assertEquals(
      programAction?.tooltip,
      "Allow files from ~/Downloads across program Studio.",
    );

    // Running Allow folder: This session invokes file.roots.grant and invalidates roots.
    const sessionAction = withProgram.find((a) =>
      a.title === "Allow folder: This session"
    )!;
    await f.commands.runContext(sessionAction);
    assertEquals(f.rpcCalls, [
      {
        method: "file.roots.grant",
        params: {
          sessionID: "tstv1-fixture",
          path: "~/Downloads/notes.md",
          scope: "session",
        },
      },
    ]);
    assertEquals(f.invalidated(), 1);
  } finally {
    f.release();
  }
});

Deno.test("file context menu distinguishes inside PDFs, previewable files, root-level outside files, and directories", () => {
  const f = fixture();
  try {
    const base = {
      sidecarId: "local",
      sessionID: "tstv1-fixture",
      directory: "/work/otk",
    };

    const insidePdf: FileTarget = {
      ...base,
      mention: { raw: "doc.pdf", path: "doc.pdf" },
      fact: {
        path: "doc.pdf",
        status: "file",
        resolved: "/work/otk/doc.pdf",
        size: 120,
        preview: "none",
      },
    };
    assertEquals(
      f.commands.contextActions({ kind: "file", data: insidePdf }).map((a) =>
        a.id
      ),
      ["file.openTab", "file.copyPath", "file.openFolder"],
    );

    const insideText: FileTarget = {
      ...base,
      mention: { raw: "notes.md", path: "notes.md" },
      fact: {
        path: "notes.md",
        status: "file",
        resolved: "/work/otk/notes.md",
        size: 20,
        preview: "text",
      },
    };
    assertEquals(
      f.commands.contextActions({ kind: "file", data: insideText }).map((a) =>
        a.id
      ),
      ["file.open", "file.openTab", "file.copyPath", "file.openFolder"],
    );

    const rootOutside: FileTarget = {
      ...base,
      mention: { raw: "/root.txt", path: "/root.txt" },
      fact: {
        path: "/root.txt",
        status: "file",
        resolved: "/root.txt",
        size: 10,
        preview: "none",
        outside: true,
      },
    };
    assertEquals(
      f.commands.contextActions({ kind: "file", data: rootOutside }).map((a) =>
        a.id
      ),
      ["file.copyPath", "file.openFolder"],
    );

    const dirTarget: FileTarget = {
      ...base,
      mention: { raw: "docs", path: "docs" },
      fact: {
        path: "docs",
        status: "directory",
        resolved: "/work/otk/docs",
        size: 0,
        preview: "none",
      },
    };
    assertEquals(
      f.commands.contextActions({ kind: "file", data: dirTarget }).map((a) =>
        a.id
      ),
      ["file.copyPath", "file.openFolder"],
    );
  } finally {
    f.release();
  }
});
