// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import type * as TS from "typescript";
import { productionSources } from "./analysis.ts";

export const pilot = [
  "packages/client/primary-action.ts",
  "packages/ui/components/PrimaryAction.tsx",
  "packages/ui/components/Prompt.tsx",
  "packages/ui/components/prompt/ComposerField.tsx",
  "packages/ui/components/prompt/PromptText.tsx",
  "packages/ui/components/prompt/Completion.tsx",
  "packages/ui/components/prompt/autocomplete.ts",
  "packages/ui/components/prompt/composer-rules.ts",
  "packages/ui/components/prompt/footer/SubmitControl.tsx",
  "packages/ui/components/prompt/paste.ts",
  "packages/ui/features/prompt/paste.ts",
  "packages/ui/keyboard/focus.ts",
] as const;

const aliases = {
  "@otk/client": ["packages/client/mod.ts"],
  "@otk/ui": ["packages/ui/mod.ts"],
  "@otk/protocol": ["packages/protocol/mod.ts"],
};

// The compiler can use its own in-memory host without initializing the Node
// watch system (which reads environment variables as soon as it is loaded).
const compilerFile = createRequire(import.meta.url).resolve("typescript");
const ts: typeof TS = runInNewContext(
  `${await Deno.readTextFile(compilerFile)}\n;ts;`,
  {},
  { filename: compilerFile },
);
const lib = compilerFile.slice(0, compilerFile.lastIndexOf("/"));

export function checkReferences(
  sources: ReadonlyMap<string, string>,
  files: readonly string[],
) {
  const scripts = new Map(
    [...sources].filter(([path]) => /\.[cm]?[jt]sx?$/.test(path))
      .map((
        [path, code],
      ) => [`/repo/${path}`, ts.ScriptSnapshot.fromString(code)]),
  );
  // All checked product references must come from the source inventory, even
  // though the compiler also needs dependency declarations for contextual types.
  const dependencies = new Map<string, string | undefined>();
  const read = (file: string) => {
    const script = scripts.get(file);
    if (script) return script.getText(0, script.getLength());
    const physical = file.startsWith("/repo/node_modules/")
      ? `${Deno.cwd()}${file.slice("/repo".length)}`
      : file.startsWith(`${lib}/`)
      ? file
      : undefined;
    if (!physical) return undefined;
    if (!dependencies.has(file)) {
      let text: string | undefined;
      try {
        text = Deno.readTextFileSync(physical);
      } catch (error) {
        if (
          !(error instanceof Deno.errors.NotFound) &&
          !(error instanceof Deno.errors.IsADirectory) &&
          !(error instanceof Deno.errors.NotADirectory)
        ) throw error;
      }
      dependencies.set(file, text);
    }
    return dependencies.get(file);
  };
  const host: TS.LanguageServiceHost = {
    getCompilationSettings: () => ({
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      baseUrl: "/repo",
      paths: aliases,
      jsx: ts.JsxEmit.Preserve,
      lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
      allowJs: true,
    }),
    getScriptFileNames: () => [...scripts.keys()],
    getScriptVersion: () => "0",
    getScriptSnapshot: (key) => {
      const text = read(key);
      return text === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => "/repo",
    getDefaultLibFileName: () => `${lib}/lib.esnext.d.ts`,
    fileExists: (key) => read(key) !== undefined,
    readFile: read,
  };
  const service = ts.createLanguageService(host);
  const program = service.getProgram()!;
  const unreferenced: string[] = [];
  let checked = 0;
  const checker = program.getTypeChecker();

  function references(name: TS.Node, declaration: TS.Node) {
    const file = name.getSourceFile();
    const at = name.getStart(file);
    return (service.findReferences(file.fileName, at) ?? []).flatMap((group) =>
      group.references.flatMap((ref) => {
        if (
          ref.isDefinition || !scripts.has(ref.fileName) ||
          ref.fileName === file.fileName && ref.textSpan.start === at
        ) return [];
        const use = runtimeReference(
          program.getSourceFile(ref.fileName)!,
          ref.textSpan.start,
          declaration,
        );
        return use ? [use] : [];
      })
    );
  }

  function enclosingCallable(node: TS.Node, seen: Set<TS.Node>): boolean {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (!ts.isFunctionLike(parent)) continue;
      const name = functionName(parent);
      if (name) {
        return references(name, parent).length > 0 ||
          ts.isObjectLiteralExpression(parent.parent) &&
            published(parent.parent, seen);
      }
      if (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) {
        return published(parent, seen);
      }
      return false;
    }
    return false;
  }

  // Follow the value, not the property spelling. A sibling implementation of
  // the same interface does not make a never-published object live.
  function published(
    node: TS.Node,
    seen = new Set<TS.Node>(),
    member?: string,
  ): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    const parent = node.parent;
    if (!parent) return false;
    if (
      member !== undefined && ts.isPropertyAccessExpression(parent) &&
      parent.expression === node && parent.name.text === member
    ) return true;
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      return parent.arguments?.some((arg) => arg === node) ?? false;
    }
    if (ts.isJsxExpression(parent)) return ts.isJsxAttribute(parent.parent);
    if (ts.isReturnStatement(parent)) return enclosingCallable(parent, seen);
    if (ts.isArrowFunction(parent) && parent.body === node) {
      return published(parent, seen);
    }
    if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
      return references(parent.name, parent).some((use) =>
        published(use, seen, member)
      );
    }
    if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
      return published(parent.parent, seen);
    }
    if (
      ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isConditionalExpression(parent) && parent.condition !== node ||
      ts.isBinaryExpression(parent) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]
          .includes(parent.operatorToken.kind)
    ) {
      return published(parent, seen, member);
    }
    return false;
  }

  function used(node: TS.Node, name: TS.Node): boolean {
    const refs = references(name, node);
    if (!ts.isObjectLiteralExpression(node.parent)) return refs.length > 0;
    return refs.some((ref) => refersToImplementation(ref, node)) ||
      published(
        node.parent,
        new Set(),
        ts.isIdentifier(name) ? name.text : undefined,
      );
  }

  function refersToImplementation(
    ref: TS.Node,
    implementation: TS.Node,
  ): boolean {
    const owns = (symbol?: TS.Symbol) =>
      symbol?.declarations?.some((member) => member === implementation) ??
        false;
    if (owns(checker.getSymbolAtLocation(ref))) return true;
    const access = ref.parent;
    if (
      !ts.isIdentifier(ref) || !ts.isPropertyAccessExpression(access) ||
      access.name !== ref
    ) return false;
    const receiver = checker.getTypeAtLocation(access.expression);
    return receiver.isUnionOrIntersection() &&
      receiver.types.some((part) => owns(part.getProperty(ref.text)));
  }
  try {
    for (const path of files) {
      const file = program.getSourceFile(`/repo/${path}`);
      if (!file) throw new Error(`Missing D113 pilot file: ${path}`);
      const scan = (node: TS.Node) => {
        const name = functionName(node);
        if (name) {
          checked++;
          const at = name.getStart(file);
          if (!used(node, name)) {
            unreferenced.push(
              `${path}:${file.getLineAndCharacterOfPosition(at).line + 1} ${
                name.getText(file)
              }`,
            );
          }
        }
        ts.forEachChild(node, scan);
      };
      scan(file);
    }
  } finally {
    service.dispose();
  }
  return { checked, unreferenced };
}

function functionName(node: TS.Node): TS.Node | undefined {
  if (
    ts.isFunctionDeclaration(node) && node.body ||
    ts.isMethodDeclaration(node) && node.body ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) return node.name;
  if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) {
    const fn = node.initializer;
    if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
      return node.name;
    }
  }
}

function runtimeReference(
  file: TS.SourceFile,
  offset: number,
  declaration: TS.Node,
): TS.Node | undefined {
  function visit(node: TS.Node): TS.Node | undefined {
    if (node.getStart(file) > offset || node.end <= offset) return;
    if (
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ||
      ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node)
    ) return;
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      for (
        let current: TS.Node | undefined = node;
        current;
        current = current.parent
      ) {
        if (current === declaration) return;
      }
      return node.getStart(file) === offset ? node : undefined;
    }
    return ts.forEachChild(node, visit);
  }
  return visit(file);
}

Deno.test("D113 rejects a declaration referenced only by tests or a type", () => {
  const source = new Map([
    [
      "box.ts",
      `export function unused() {};
      export function used() {}; type OnlyAType = typeof unused;`,
    ],
    [
      "consumer.ts",
      `import { unused, used as invoke } from "./box.ts"; invoke();`,
    ],
  ]);
  assertEquals(checkReferences(source, ["box.ts"]), {
    checked: 2,
    unreferenced: ["box.ts:1 unused"],
  });
  source.set("consumer.ts", source.get("consumer.ts") + "unused();");
  assertEquals(checkReferences(source, ["box.ts"]).unreferenced, []);
});

for (
  const [shape, setup, use, name] of [
    [
      "argument",
      "function register(callback: () => number) { return callback(); }\nfunction callback() { return 1; }",
      "register(callback);",
      "callback",
    ],
    [
      "passed literal",
      "declare function accept(port: { run(): void }): void;\nconst port = { run() {} };",
      "accept(port);",
      "run",
    ],
    [
      "returned literal",
      "function create() { return { place() {} }; }",
      "create();",
      "place",
    ],
    [
      "typed method",
      "interface Port { listen(): void; }\nconst object: Port = { listen() {} };\nfunction bind(port: Port) { port.listen(); }\nbind({ listen: console.log });",
      "bind(object);",
      "listen",
    ],
    [
      "typed getter",
      "type Port = { readonly fact: number };\nconst object: Port = { get fact() { return 1; } };\nfunction read(port: Port) { return port.fact; }\nread({ fact: 0 });",
      "read(object);",
      "fact",
    ],
    [
      "library option",
      "declare function signal(options: { compare(a: number, b: number): boolean }): void;\nconst opts = { compare: (a: number, b: number) => a === b };",
      "signal(opts);",
      "compare",
    ],
    [
      "inline library option",
      "declare function rank(options: { weigh(input: number): number }): void;",
      "rank({ weigh: (input) => input });",
      "weigh",
    ],
    [
      "fallback implementation",
      "interface Port { at(): number; }\ndeclare const provided: Port | undefined;\nconst resolved = provided ?? { at: () => 1 };",
      "resolved.at();",
      "at",
    ],
  ] as const
) {
  Deno.test(`D113 follows ${shape} without accepting an unused callback`, () => {
    const source = (program: string) => new Map([["box.ts", program]]);
    const unused = shape === "inline library option"
      ? `${setup}\nconst options = { weigh: (input: number) => input };`
      : setup;
    const dead = checkReferences(source(unused), ["box.ts"]);
    assertEquals(
      dead.unreferenced.some((entry) => entry.endsWith(` ${name}`)),
      true,
      name,
    );
    assertEquals(
      checkReferences(source(`${setup}\n${use}`), ["box.ts"]).unreferenced,
      [],
    );
  });
}

if (import.meta.main) {
  const root = Deno.args[0] ? new URL(Deno.args[0]) : undefined;
  const sources = await productionSources(root);
  const files = pilot.filter((path) => sources.has(path));
  const result = checkReferences(sources, files);
  console.log(JSON.stringify({ files, ...result }, null, 2));
  if (result.unreferenced.length) Deno.exit(1);
}
