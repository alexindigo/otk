// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { type FileFact, OperationFailure } from "@otk/protocol";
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

Deno.test("preview links reject missing, directory and outside targets with operation feedback facts", async () => {
  const commands = new CommandHub();
  let opened: {
    preview: { name: string };
    onOpenFile(path: string): Promise<void>;
  } | undefined;
  const releaseDialog = commands.register<
    { input: NonNullable<typeof opened> }
  >({
    id: "dialog.open",
    title: "Open dialog",
    category: "Test",
    arguments: { type: "object" },
    run(_context, args: { input: NonNullable<typeof opened> }) {
      opened = args.input;
    },
  });
  let fact: FileFact | undefined;
  const release = registerFileCommands(
    commands,
    () =>
      ({
        base: new URL("https://sidecar.example/api/"),
        rpc: {
          call(_method: string, input: { path: string }) {
            return Promise.resolve({
              kind: "text",
              name: input.path.split("/").at(-1),
              resolved: input.path,
              size: 10,
              text: "Source",
              truncated: false,
            });
          },
        },
      }) as unknown as SidecarConnection,
    () => ({ resolve: () => Promise.resolve(fact) }) as unknown as FileFacts,
  );
  const target: FileTarget = {
    sidecarId: "local",
    sessionID: "tstv1-fixture",
    mention: { raw: "plan.md", path: "plan.md" },
    fact: {
      path: "plan.md",
      status: "file",
      resolved: "/work/plan.md",
      size: 10,
      preview: "text",
    },
  };
  try {
    await commands.run("file.open", target);
    const openFile = opened!.onOpenFile;
    const invalid: [FileFact | undefined, string][] = [
      [undefined, "File is unavailable"],
      [{ path: "other.md", status: "absent" }, "File not found"],
      [{
        path: "other.md",
        status: "directory",
        resolved: "/work/other.md",
        size: 0,
        preview: "none",
      }, "This path is a directory"],
      [{
        path: "other.md",
        status: "file",
        resolved: "/outside/other.md",
        size: 10,
        preview: "none",
        outside: true,
      }, "Outside allowed folders"],
    ];
    for (const [value, reason] of invalid) {
      fact = value;
      const error = await assertRejects(
        () => openFile("other.md"),
        OperationFailure,
      );
      assertEquals(error.code, "file-unavailable");
      assertEquals(error.outcome, "rejected");
      assertEquals(error.facts, { actionLabel: "Open preview", reason });
    }
    fact = {
      path: "other.md",
      status: "file",
      resolved: "/work/other.md",
      size: 10,
      preview: "text",
    };
    await openFile("other.md");
    assertEquals(opened!.preview.name, "other.md");
  } finally {
    release();
    releaseDialog();
  }
});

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
