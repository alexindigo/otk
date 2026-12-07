// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 4, rule 3 and addendum 5, item 3: no adapter publishes a ledger
// handoff outcome as a failure. A prompt port reports a proven no-admission
// blocker by returning `{ state: "blocked" }`; a thrown `session.busy` would
// reach the adapter's generic wrapper, which records thrown refusals as
// transcript failures and session errors.
import { assertEquals } from "@std/assert";
import { literal, nodes, parse } from "./syntax.ts";

/** Each `new OperationFailure(..., "session.busy", ...)` in one source. */
export function thrownBusyRefusals(source: string, path: string): string[] {
  const found: string[] = [];
  for (const node of nodes(parse(source, path))) {
    if (
      node.type !== "NewExpression" || node.callee.type !== "Identifier" ||
      node.callee.name !== "OperationFailure"
    ) continue;
    if (node.arguments.some((arg) => literal(arg) === "session.busy")) {
      found.push(`${path}:${node.loc?.start.line}`);
    }
  }
  return found;
}

/** Every adapter's prompt port module. */
async function promptPorts(): Promise<string[]> {
  const root = new URL("../../packages/", import.meta.url);
  const files: string[] = [];
  for await (const pkg of Deno.readDir(root)) {
    if (!pkg.isDirectory || !pkg.name.startsWith("harness-")) continue;
    const dir = new URL(`${pkg.name}/`, root);
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isFile && /^prompt[^/]*\.ts$/.test(entry.name)) {
        files.push(new URL(entry.name, dir).pathname);
      }
    }
  }
  return files.sort();
}

Deno.test("addendum 4: no adapter prompt port throws a busy refusal; it returns the blocker", async () => {
  const ports = await promptPorts();
  assertEquals(ports.length >= 2, true, "both opencode prompt ports are seen");
  const found: string[] = [];
  for (const path of ports) {
    found.push(...thrownBusyRefusals(await Deno.readTextFile(path), path));
  }
  assertEquals(found, []);
});

Deno.test("the check rejects a port that throws its busy blocker", () => {
  const rejected = `
    import { OperationFailure } from "@otk/protocol";
    export async function prompt() {
      throw new OperationFailure("rejected", "session.busy", new Error("busy"));
    }
  `;
  assertEquals(thrownBusyRefusals(rejected, "fixture.ts"), ["fixture.ts:4"]);
  const returned = `
    export async function prompt(messageID: string) {
      return { state: "blocked", messageID, blocker: "native-busy" };
    }
  `;
  assertEquals(thrownBusyRefusals(returned, "fixture.ts"), []);
});
