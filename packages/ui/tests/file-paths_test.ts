// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  CommandHub,
  type FileFacts,
  type FolderScopeInfo,
  type SidecarConnection,
} from "@otk/client";
import {
  type FileTarget,
  registerFileCommands,
} from "../features/file-paths.tsx";

function setup(
  scopeInfo: FolderScopeInfo = { projectName: "otk" },
) {
  const commands = new CommandHub();
  const rpcCalls: { method: string; params: unknown }[] = [];
  let invalidated = 0;
  const conn = {
    base: new URL("http://localhost:8080/api/"),
    status: () => "connected",
    subscribe: () => () => {},
    rpc: {
      call(method: string, params: unknown) {
        rpcCalls.push({ method, params });
        return Promise.resolve({
          folder: "/home/u/Downloads",
          scope: (params as { scope?: string })?.scope ?? "session",
          scopeID: "tstv1-fixture",
        });
      },
    },
    terminals: {
      state: { list: [] },
      subscribe: () => () => {},
    },
  } as unknown as SidecarConnection;
  const fileFacts = {
    invalidate: () => {},
    invalidateRoots: () => {
      invalidated++;
    },
  } as unknown as FileFacts;
  const release = registerFileCommands(
    commands,
    () => conn,
    () => fileFacts,
    () => scopeInfo,
  );
  return {
    commands,
    rpcCalls,
    get invalidated() {
      return invalidated;
    },
    release,
  };
}

Deno.test("registerFileCommands projects Allow folder for grantable outside files and executes grant + live invalidation", async () => {
  const noProgram = setup({ projectName: "otk" });
  try {
    const outsideTarget: FileTarget = {
      sidecarId: "local",
      sessionID: "tstv1-fixture",
      directory: "/work",
      mention: { raw: "~/Downloads/notes.md", path: "~/Downloads/notes.md" },
      fact: {
        path: "~/Downloads/notes.md",
        status: "file",
        resolved: "/home/u/Downloads/notes.md",
        size: 120,
        preview: "none",
        outside: true,
        grantFolder: "/home/u/Downloads",
      },
    };
    const actions = noProgram.commands.contextActions({
      kind: "file",
      data: outsideTarget,
    });
    assertEquals(
      actions.map((a) => [a.id, a.title, a.group, a.unavailable]),
      [
        ["file.copyPath", "Copy path", undefined, undefined],
        ["file.openFolder", "Open folder in terminal", undefined, undefined],
        [
          "file.allowFolder",
          "Allow folder: This session",
          "allow-folder",
          undefined,
        ],
        [
          "file.allowFolder",
          "Allow folder: This project",
          "allow-folder",
          undefined,
        ],
        [
          "file.allowFolder",
          "Allow folder: This program",
          "allow-folder",
          "This project is not in a program",
        ],
        [
          "file.allowFolder",
          "Allow folder: All sessions",
          "allow-folder",
          undefined,
        ],
      ],
    );
    assertEquals(
      actions[2].tooltip,
      "Allow files from ~/Downloads in this session.",
    );
    assertEquals(
      noProgram.commands.availability(
        "file.openTab",
        undefined,
        outsideTarget,
      ),
      {
        available: false,
        hidden: true,
        reason: "Outside allowed folders",
      },
    );

    await noProgram.commands.runContext(actions[2]);
    assertEquals(noProgram.rpcCalls, [{
      method: "file.roots.grant",
      params: {
        sessionID: "tstv1-fixture",
        path: "~/Downloads/notes.md",
        scope: "session",
      },
    }]);
    assertEquals(noProgram.invalidated, 1);
  } finally {
    noProgram.release();
  }

  const withProgram = setup({ projectName: "otk", programName: "Studio" });
  try {
    const outsideTarget: FileTarget = {
      sidecarId: "local",
      sessionID: "tstv1-fixture",
      directory: "/work",
      mention: { raw: "~/Downloads/notes.md", path: "~/Downloads/notes.md" },
      fact: {
        path: "~/Downloads/notes.md",
        status: "file",
        resolved: "/home/u/Downloads/notes.md",
        size: 120,
        preview: "none",
        outside: true,
        grantFolder: "/home/u/Downloads",
      },
    };
    const actions = withProgram.commands.contextActions({
      kind: "file",
      data: outsideTarget,
    });
    const programAction = actions.find((a) =>
      a.title === "Allow folder: This program"
    )!;
    assertEquals(programAction.unavailable, undefined);
    assertEquals(
      programAction.tooltip,
      "Allow files from ~/Downloads across program Studio.",
    );
    await withProgram.commands.runContext(programAction);
    assertEquals(withProgram.rpcCalls, [{
      method: "file.roots.grant",
      params: {
        sessionID: "tstv1-fixture",
        path: "~/Downloads/notes.md",
        scope: "program",
      },
    }]);
    assertEquals(withProgram.invalidated, 1);
  } finally {
    withProgram.release();
  }
});

Deno.test("registerFileCommands hides open, openTab, and Allow folder for ungrantable outside files and preserves inside PDF, text, and directory menus", () => {
  const env = setup({ projectName: "otk" });
  try {
    const makeTarget = (fact: FileTarget["fact"]): FileTarget => ({
      sidecarId: "local",
      sessionID: "tstv1-fixture",
      directory: "/work",
      mention: { raw: fact.path, path: fact.path },
      fact,
    });

    const ungrantableOutside = makeTarget({
      path: "outbound.png",
      status: "file",
      resolved: "/work/outbound.png",
      size: 40,
      preview: "none",
      outside: true,
    });
    assertEquals(
      env.commands.contextActions({ kind: "file", data: ungrantableOutside })
        .map((a) => a.id),
      ["file.copyPath", "file.openFolder"],
    );
    assertEquals(
      env.commands.availability("file.openTab", undefined, ungrantableOutside),
      {
        available: false,
        hidden: true,
        reason: "Outside allowed folders",
      },
    );

    const insidePdf = makeTarget({
      path: "report.pdf",
      status: "file",
      resolved: "/work/report.pdf",
      size: 1024,
      preview: "none",
    });
    assertEquals(
      env.commands.contextActions({ kind: "file", data: insidePdf })
        .map((a) => a.id),
      ["file.openTab", "file.copyPath", "file.openFolder"],
    );

    const insideText = makeTarget({
      path: "notes.md",
      status: "file",
      resolved: "/work/notes.md",
      size: 42,
      preview: "text",
    });
    assertEquals(
      env.commands.contextActions({ kind: "file", data: insideText })
        .map((a) => a.id),
      ["file.open", "file.openTab", "file.copyPath", "file.openFolder"],
    );

    const directory = makeTarget({
      path: "docs",
      status: "directory",
      resolved: "/work/docs",
      size: 0,
      preview: "none",
    });
    assertEquals(
      env.commands.contextActions({ kind: "file", data: directory })
        .map((a) => a.id),
      ["file.copyPath", "file.openFolder"],
    );
  } finally {
    env.release();
  }
});
