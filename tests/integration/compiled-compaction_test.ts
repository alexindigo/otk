// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { nativeCommand } from "../support/native-environment.ts";
import { preparedBinary } from "../support/prepared-binaries.ts";
import { tempDir, test } from "../support/resources.ts";

test("the compiled binary compacts a database with its own permissions", async () => {
  const binary = await preparedBinary();
  const state = await tempDir("compiled-compact-");
  const path = join(state, "otk.db");
  {
    using db = new DatabaseSync(path);
    db.exec("CREATE TABLE t(a); INSERT INTO t VALUES('kept')");
  }
  const migrate = async (...args: string[]) => {
    const { success, stdout, stderr } = await nativeCommand(binary, {
      args: ["migrate", "compact-database", "--state", state, ...args],
    }).output();
    const text = new TextDecoder().decode(stdout) +
      new TextDecoder().decode(stderr);
    assertEquals(success, true, text);
    return text;
  };
  assertStringIncludes(await migrate(), "Dry run");
  assertStringIncludes(await migrate("--apply"), "Kept the original");
  using db = new DatabaseSync(path, { readOnly: true });
  assertEquals(db.prepare("SELECT a FROM t").get()?.a, "kept");
  assertEquals(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 2);
});
