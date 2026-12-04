// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sourceInventory } from "./analysis.ts";
import { member, ViewSource } from "./state-lint-source.ts";
import { property, type t } from "./syntax.ts";

const owner = "packages/client/browser-storage.ts";
const areas = new Set(["localStorage", "sessionStorage", "indexedDB"]);
const globals = new Set(["globalThis", "window", "self", "global"]);

function storageBoundary(source: ViewSource, node: t.Node): string | undefined {
  const ref = source.ref(node);
  if (ref?.node.type !== "Identifier") return;
  const { name } = ref.node;
  if (source.binding(name, ref.node)) return;
  if (areas.has(name)) return name;
  if (globals.has(name)) {
    const key = ref.keys[0];
    if (areas.has(key)) return key;
  }
}

function storageAccesses(files: ReadonlyMap<string, string>): string[] {
  const violations = new Set<string>();
  for (const [path, text] of files) {
    if (path === owner || !/localStorage|sessionStorage|indexedDB/.test(text)) {
      continue;
    }
    const source = new ViewSource(path, text, new Map());
    const add = (name: string) =>
      violations.add(`${path}: access ${name} through ${owner}`);
    for (const node of source.all) {
      if (member(node) || node.type === "Identifier") {
        const parent = source.parent.get(node);
        if (
          node.type === "Identifier" &&
          (member(parent) && parent.property === node && !parent.computed ||
            parent?.type === "ObjectProperty" && parent.key === node &&
              !parent.computed && parent.value !== node)
        ) continue;
        const found = storageBoundary(source, node);
        if (found) add(found);
      }
      if (
        node.type === "VariableDeclarator" && node.id.type === "ObjectPattern"
      ) {
        const ref = source.ref(node.init);
        if (
          ref?.node.type !== "Identifier" || ref.keys.length ||
          !globals.has(ref.node.name) || source.binding(ref.node.name, ref.node)
        ) continue;
        for (const entry of node.id.properties) {
          if (entry.type !== "ObjectProperty") continue;
          const key = entry.computed
            ? source.staticKey(entry.key)
            : property(entry.key);
          if (key && areas.has(key)) add(key);
        }
      }
    }
  }
  return [...violations].sort();
}

Deno.test("only the browser-storage owner uses browser storage globals", async () => {
  assertEquals(
    storageAccesses(
      await sourceInventory({
        include: (path) => /\.(?:[cm]?[jt]sx?)$/.test(path),
      }),
    ),
    [],
  );
});

Deno.test("browser-storage boundary rejects bare, computed and destructured globals", () => {
  const rejected = "packages/ui/rejected.ts";
  assertEquals(
    storageAccesses(
      new Map([
        [owner, "globalThis.localStorage.getItem('allowed');"],
        [
          "packages/client/allowed.ts",
          `function f(localStorage: Storage) { return localStorage.length; }
         const thing = { indexedDB: 'ordinary property' }; thing.indexedDB;
         browserStorage('sessionStorage');`,
        ],
        [
          rejected,
          `localStorage.getItem('bad');
         const browser = window; const key = 'sessionStorage'; browser[key];
         const { indexedDB: db } = globalThis;`,
        ],
      ]),
    ),
    ["indexedDB", "localStorage", "sessionStorage"].map((name) =>
      `${rejected}: access ${name} through ${owner}`
    ),
  );
});
