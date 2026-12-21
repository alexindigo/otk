// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { literal, nodes, parse, property } from "./syntax.ts";

function bypasses(source: string): number[] {
  const violations: number[] = [];
  for (const call of nodes(parse(source))) {
    if (call.type !== "CallExpression" && call.type !== "NewExpression") {
      continue;
    }
    const callee = property(call.callee);
    const command = call.arguments[0];
    const name = literal(command);
    const rawDeno = callee === "Command" &&
      call.callee.type === "MemberExpression" &&
      property(call.callee.object) === "Deno";
    const rawNode = /^(spawn|spawnSync|execFile|execFileSync)$/.test(
      callee ?? "",
    ) && call.arguments.length > 0;
    if (!rawDeno && !rawNode) continue;
    const code = source.slice(call.start!, call.end!);
    const native = name && /(?:^|\/)(?:opencode(?:-pty)?|otk)$/.test(name);
    const otherEntry = /main\.ts|migrated-history\.py|sourceSidecarArgs/.test(
      code,
    );
    const unknownDeno = rawDeno && name === undefined &&
      !(command?.type === "CallExpression" &&
        property(command.callee) === "execPath");
    if (native || otherEntry || unknownDeno) {
      violations.push(call.loc!.start.line);
    }
  }
  return violations;
}

Deno.test("native process guard rejects bare Deno and Node launch sites", () => {
  assertEquals(
    bypasses(`new Deno.Command(binary, {args: ["--version"]});
spawn("/opt/otk", []);
new Deno.Command(Deno.execPath(), {args: ["run", "main.ts"]});
nativeCommand(binary, {args: ["--version"]});
nativeCommand(Deno.execPath(), {args: ["run", "main.ts"]}).spawn();
ownedProcess(binary, [], {});
new Deno.Command("git", {args: ["status"]});`),
    [1, 2, 3],
  );
});

Deno.test("native fixture launches use the shared environment boundary", async () => {
  const failures: string[] = [];
  async function scan(directory: string): Promise<void> {
    for await (const entry of Deno.readDir(directory)) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory && !["node_modules", "dist"].includes(entry.name)) {
        await scan(path);
      } else if (
        entry.isFile && /\.[cm]?[jt]sx?$/.test(path) &&
        path !== "tests/support/native-environment.ts"
      ) {
        const source = await Deno.readTextFile(path);
        failures.push(...bypasses(source).map((line) => `${path}:${line}`));
      }
    }
  }
  for (const path of ["support", "integration", "browser", "docker", "unit"]) {
    await scan(`tests/${path}`);
  }
  assertEquals(
    failures.sort(),
    [],
    "Route native launches through nativeCommand or ownedProcess",
  );
});
