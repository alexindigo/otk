// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { hashFiles } from "./source.ts";

async function assets() {
  const paths: string[] = [];
  async function visit(dir: string) {
    for await (const entry of Deno.readDir(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) await visit(path);
      else if (entry.isFile) paths.push(path);
      else throw new Error(`Unexpected web asset type: ${path}`);
    }
  }
  await visit("web/dist");
  if (!paths.includes("web/dist/index.html")) {
    throw new Error("No prepared web index");
  }
  return await hashFiles(paths.sort());
}
const path = (tree: string) => `.test-state/builds/${tree}/visual-web.json`;
const read = (file: string) =>
  Deno.readTextFile(file).then(JSON.parse).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
const same = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([k, v]) => b[k] === v);

/** Same served assets as ordinary prepare, without native binaries/consumers. */
export async function visualWeb(tree: string, recordSealed = false) {
  const tracked = Deno.env.get("OTK_VISUAL_TRACKED") ?? null;
  const sealed = !!Deno.env.get("OTK_VISUAL_INPUT");
  const standard = await read(`.test-state/builds/${tree}/receipt.json`);
  const previous = await read(path(tree));
  if (recordSealed && (!sealed || !tracked)) {
    throw new Error(
      "Web-only receipt must describe the separate sealed web preparation",
    );
  }
  if (!standard && !previous && !recordSealed) {
    if (sealed) throw new Error("Missing sealed visual web receipt");
    const status = await new Deno.Command(Deno.execPath(), {
      args: ["task", "build:web"],
      stdout: "inherit",
      stderr: "inherit",
    }).spawn().status;
    if (!status.success) {
      throw new Error(`Web-only prepare exited ${status.code}`);
    }
  }
  const web = await assets();
  const receipt = standard ?? (recordSealed ? undefined : previous);
  if (
    receipt && (!receipt.web || receipt.schema !== 1 || receipt.tree !== tree ||
      (!standard && receipt.tracked !== tracked) || !same(receipt.web, web))
  ) {
    throw new Error("Prepared visual web asset identity mismatch");
  }
  if (!receipt) {
    await Deno.mkdir(join(path(tree), ".."), { recursive: true });
    await Deno.writeTextFile(
      path(tree),
      JSON.stringify({ schema: 1, tree, tracked, web }),
    );
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(web)),
  );
  return [...new Uint8Array(digest)].map((value) =>
    value.toString(16).padStart(2, "0")
  ).join("");
}
