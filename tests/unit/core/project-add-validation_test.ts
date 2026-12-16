// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { test } from "../../support/resources.ts";
import { fixture } from "../../support/config.ts";
import { stub } from "./rpc_test.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import {
  assertProjectDirectory,
  projectDirectoryParam,
} from "../../../core/features/project-scan.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import {
  ExecutionFailure,
  publicFailure,
} from "../../../core/requests/failures.ts";

test("assertProjectDirectory maps stat failures and non-directories to directory field ExecutionFailure", async () => {
  const dirInfo = { isDirectory: true } as Deno.FileInfo;
  const fileInfo = { isDirectory: false } as Deno.FileInfo;
  await assertProjectDirectory("/valid", () => Promise.resolve(dirInfo));

  const missing = await assertRejects(
    () =>
      assertProjectDirectory(
        "/missing",
        () => Promise.reject(new Deno.errors.NotFound("os error 2")),
      ),
    ExecutionFailure,
  );
  assertEquals(missing.failure, {
    code: "project.directory.missing",
    field: "directory",
    retry: "new-intent",
    facts: { reason: "Directory does not exist.", outcome: "rejected" },
  });

  const notDir = await assertRejects(
    () =>
      assertProjectDirectory(
        "/file/child",
        () => Promise.reject(new Deno.errors.NotADirectory("os error 20")),
      ),
    ExecutionFailure,
  );
  assertEquals(notDir.failure, {
    code: "project.directory.invalid",
    field: "directory",
    retry: "new-intent",
    facts: { reason: "Path is not a directory.", outcome: "rejected" },
  });

  const plainFile = await assertRejects(
    () => assertProjectDirectory("/file", () => Promise.resolve(fileInfo)),
    ExecutionFailure,
  );
  assertEquals(plainFile.failure, {
    code: "project.directory.invalid",
    field: "directory",
    retry: "new-intent",
    facts: { reason: "Path is not a directory.", outcome: "rejected" },
  });

  const denied = await assertRejects(
    () =>
      assertProjectDirectory(
        "/root-only",
        () => Promise.reject(new Deno.errors.PermissionDenied("os error 13")),
      ),
    ExecutionFailure,
  );
  assertEquals(denied.failure, {
    code: "project.directory.denied",
    field: "directory",
    retry: "new-intent",
    facts: {
      reason: "Permission denied reading that directory.",
      outcome: "rejected",
    },
  });

  const unexpected = new Error("unexpected I/O error");
  const thrown = await assertRejects(
    () => assertProjectDirectory("/io", () => Promise.reject(unexpected)),
    Error,
  );
  assertEquals(thrown, unexpected);
});

test("projectDirectoryParam resolves valid paths and maps invalid inputs to directory field ExecutionFailure", () => {
  assertEquals(projectDirectoryParam("/example/project"), "/example/project");
  for (const invalid of ["", "   ", 42, undefined, "/bad\0path"]) {
    const error = assertThrows(
      () => projectDirectoryParam(invalid),
      ExecutionFailure,
    );
    assertEquals(error.failure, {
      code: "project.directory.invalid",
      field: "directory",
      retry: "new-intent",
      facts: {
        reason: "Enter a valid project directory path.",
        outcome: "rejected",
      },
    });
  }
});

function inboxHarness(root: string) {
  const db = new OtkDb(root, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const inbox = new InboxFeature(
    stores,
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
  );
  const calls: unknown[] = [];
  const rpc = new RpcRegistry(stub({}, calls), db);
  let placements = 0;
  const originalPrepare = rpc.context.preparePlacedTarget;
  rpc.context.preparePlacedTarget = (scope, execution) => {
    placements++;
    return originalPrepare!(scope, execution);
  };
  inbox.register(rpc);
  return {
    rpc,
    calls,
    placements: () => placements,
    close() {
      inbox.close();
      db.close();
    },
  };
}

test("projects.add maps missing, non-directory, and blank paths to directory field ExecutionFailure before placement", async () => {
  const root = await fixture();
  const file = join(root, "plain-file");
  await Deno.writeTextFile(file, "not a directory");
  const missing = join(root, "does-not-exist");
  const underFile = join(file, "child");
  const h = inboxHarness(root);
  try {
    const cases: Array<{
      label: string;
      directory: unknown;
      code: string;
      reason: string;
    }> = [
      {
        label: "missing directory",
        directory: missing,
        code: "project.directory.missing",
        reason: "Directory does not exist.",
      },
      {
        label: "file path",
        directory: file,
        code: "project.directory.invalid",
        reason: "Path is not a directory.",
      },
      {
        label: "path beneath a file",
        directory: underFile,
        code: "project.directory.invalid",
        reason: "Path is not a directory.",
      },
      {
        label: "empty directory string",
        directory: "",
        code: "project.directory.invalid",
        reason: "Enter a valid project directory path.",
      },
      {
        label: "whitespace directory string",
        directory: "   ",
        code: "project.directory.invalid",
        reason: "Enter a valid project directory path.",
      },
    ];
    for (const item of cases) {
      const error = await assertRejects(
        () => h.rpc.dispatch("projects.add", { directory: item.directory }),
        ExecutionFailure,
        undefined,
        item.label,
      );
      const failure = publicFailure(error, () => {});
      assertEquals(failure.code, item.code, item.label);
      assertEquals(failure.field, "directory", item.label);
      assertEquals(failure.retry, "new-intent", item.label);
      assertEquals(failure.facts?.reason, item.reason, item.label);
      assertEquals(failure.facts?.outcome, "rejected", item.label);
      assert(
        !failure.facts?.details?.includes("action.rejected"),
        item.label,
      );
    }
    assertEquals(
      h.placements(),
      0,
      "invalid directories must fail before placement",
    );
    assertEquals(h.calls, [], "invalid directories must never create sessions");
  } finally {
    h.close();
  }
});
