// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { literal, property, type t } from "./syntax.ts";

const OWNER = "packages/client/external-links.ts";

const OWNER_EXPORTS = [
  "safeWebUrl",
  "safeExternalHref",
  "safeBlobUrl",
  "safeWebOrBlobUrl",
  "safeNewTabHref",
  "safeLinkDestination",
] as const;

const REQUIRED_CONSUMERS: ReadonlyArray<
  readonly [path: string, symbol: string]
> = [
  ["packages/ui/components/Link.tsx", "safeLinkDestination"],
  ["packages/ui/components/LinkActions.tsx", "safeExternalHref"],
  ["packages/ui/components/Blocks.tsx", "safeExternalHref"],
  ["packages/ui/components/FormField.tsx", "safeWebUrl"],
  ["packages/ui/components/image-preview.ts", "safeWebOrBlobUrl"],
  ["packages/client/inline-images.ts", "safeWebUrl"],
  ["packages/client/desktop-bridge.ts", "safeWebUrl"],
  ["packages/client/auth.ts", "safeWebUrl"],
  ["packages/ui/terminal/ghostty/terminal-links.ts", "safeWebUrl"],
  ["packages/ui/terminal/adapter.ts", "safeWebUrl"],
  ["packages/ui/features/provider-settings.tsx", "safeWebUrl"],
  ["packages/ui/features/link-target.ts", "safeNewTabHref"],
  ["packages/ui/features/context-menu.ts", "safeNewTabHref"],
];

const LOCATION_BASE =
  /^(?:(?:window|globalThis)\.)?location(?:\.href|\.origin)?$/;
const AD_HOC_REGEXES = [
  /\^.*https\?:.*(?:\\?\/\\?\/|blob:|\$)/i,
  /\^\(?https\?:.*blob:/i,
  /\^mailto:/i,
];
const PROTOCOL_LITERALS = new Set(["http:", "mailto:"]);
const FORBIDDEN_OWNER_GLOBALS = new Set(["location", "window", "document"]);

function isTargetFile(path: string): boolean {
  return /\.[jt]sx?$/.test(path) && (
    path.startsWith("packages/client/") ||
    path.startsWith("packages/ui/") ||
    path.startsWith("web/src/")
  );
}

function isProtocolMember(node: t.Node): boolean {
  return (node.type === "MemberExpression" ||
    node.type === "OptionalMemberExpression") &&
    !node.computed &&
    property(node.property) === "protocol";
}

function isStaticApiAgainstOrigin(
  source: Source,
  firstArg: t.Node | undefined,
  baseName: string,
): boolean {
  const value = literal(source.value(firstArg));
  return baseName === "location.origin" && !!value && value.startsWith("/api/");
}

function isPropertyKey(source: Source, node: t.Identifier): boolean {
  const parent = source.parent.get(node);
  if (!parent) return false;
  if (
    (parent.type === "MemberExpression" ||
      parent.type === "OptionalMemberExpression") &&
    !parent.computed &&
    parent.property === node
  ) return true;
  if (
    parent.type === "ObjectProperty" && !parent.computed && parent.key === node
  ) return true;
  if (
    (parent.type === "ObjectMethod" || parent.type === "ClassMethod" ||
      parent.type === "ClassProperty" ||
      parent.type === "TSPropertySignature") &&
    !parent.computed &&
    parent.key === node
  ) return true;
  return false;
}

export function externalLinkProblems(path: string, text: string): string[] {
  if (!isTargetFile(path)) return [];
  const source = new Source(text, path);
  const issues = new Set<string>();

  if (path === OWNER) {
    const exported = new Set<string>();
    for (const node of source.all) {
      if (node.type === "ExportNamedDeclaration") {
        if (
          node.declaration?.type === "FunctionDeclaration" &&
          node.declaration.id
        ) {
          exported.add(node.declaration.id.name);
        } else if (node.declaration?.type === "VariableDeclaration") {
          for (const decl of node.declaration.declarations) {
            if (decl.id.type === "Identifier") exported.add(decl.id.name);
          }
        }
        for (const spec of node.specifiers) {
          if (spec.type === "ExportSpecifier") {
            const name = property(spec.exported);
            if (name) exported.add(name);
          }
        }
      }
      if (
        node.type === "NewExpression" &&
        source.name(node.callee) === "URL" &&
        node.arguments.length >= 2
      ) {
        issues.add("owner must not call 2-argument new URL(...)");
      }
      if (
        node.type === "Identifier" &&
        FORBIDDEN_OWNER_GLOBALS.has(node.name) &&
        !isPropertyKey(source, node)
      ) {
        issues.add(`owner must not reference ${node.name}`);
      }
    }
    for (const name of OWNER_EXPORTS) {
      if (!exported.has(name)) {
        issues.add(`owner missing export ${name}`);
      }
    }
    return [...issues];
  }

  for (const node of source.all) {
    if (
      (node.type === "NewExpression" && source.name(node.callee) === "URL") ||
      ((node.type === "CallExpression" ||
        node.type === "OptionalCallExpression") &&
        source.name(node.callee) === "URL.parse")
    ) {
      if (node.type !== "NewExpression") {
        issues.add("URL.parse outside external-links owner");
      }
      if (node.arguments.length >= 2) {
        const baseName = source.name(node.arguments[1]);
        if (
          baseName &&
          LOCATION_BASE.test(baseName) &&
          !isStaticApiAgainstOrigin(source, node.arguments[0], baseName)
        ) {
          issues.add("origin-relative URL parsing");
        }
      }
    }

    if (
      node.type === "RegExpLiteral" &&
      AD_HOC_REGEXES.some((pattern) => pattern.test(node.pattern))
    ) {
      issues.add("ad-hoc external-URL regex");
    }

    if (node.type === "ArrayExpression") {
      for (const element of node.elements) {
        if (!element || element.type === "SpreadElement") continue;
        const value = literal(element);
        if (value && PROTOCOL_LITERALS.has(value)) {
          issues.add("ad-hoc protocol list");
        }
      }
    }

    if (node.type === "BinaryExpression") {
      const leftLiteral = literal(node.left);
      const rightLiteral = literal(node.right);
      if (
        (isProtocolMember(node.left) && rightLiteral &&
          PROTOCOL_LITERALS.has(rightLiteral)) ||
        (isProtocolMember(node.right) && leftLiteral &&
          PROTOCOL_LITERALS.has(leftLiteral))
      ) {
        issues.add("ad-hoc protocol check");
      }
    }
  }

  return [...issues];
}

export function consumerWiringProblems(
  path: string,
  text: string,
  symbol: string,
): string[] {
  const source = new Source(text, path);
  const expectedModule = path.startsWith("packages/client/")
    ? "./external-links.ts"
    : "@otk/client";
  const hasImport = source.all.some((node) =>
    node.type === "ImportDeclaration" &&
    node.source.value === expectedModule &&
    node.specifiers.some((spec) =>
      spec.type === "ImportSpecifier" &&
      property(spec.imported) === symbol
    )
  );
  if (!hasImport) {
    return [`${path}: must import ${symbol} from ${expectedModule}`];
  }
  const hasLiveCall = source.all.some((node) =>
    (node.type === "CallExpression" ||
      node.type === "OptionalCallExpression") &&
    source.live(node) &&
    source.imported(node.callee)?.module === expectedModule &&
    source.imported(node.callee)?.name === symbol
  );
  if (!hasLiveCall) {
    return [`${path}: must call ${symbol} from ${expectedModule}`];
  }
  return [];
}

Deno.test("external link admission has one owner and every migrated consumer delegates to it", async () => {
  const files = await productionSources();
  const findings: string[] = [];

  for (const [path, text] of files) {
    findings.push(
      ...externalLinkProblems(path, text).map((issue) => `${path}: ${issue}`),
    );
  }

  const ownerText = files.get(OWNER);
  if (!ownerText) {
    findings.push(`${OWNER}: missing owner file`);
  }

  for (const [path, symbol] of REQUIRED_CONSUMERS) {
    const text = files.get(path);
    if (!text) {
      findings.push(`${path}: missing consumer file`);
      continue;
    }
    findings.push(...consumerWiringProblems(path, text, symbol));
  }

  assertEquals(findings, []);
});

Deno.test("external link policy catches synthetic violations and admits valid owner and diagnostics code", () => {
  assertEquals(
    externalLinkProblems(
      "packages/ui/components/Sample.tsx",
      "const u = new URL(href, location.href);",
    ),
    ["origin-relative URL parsing"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/ui/components/Sample.tsx",
      "const u = new URL(href, window.location.origin);",
    ),
    ["origin-relative URL parsing"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/client/sample.ts",
      "const u = new URL(href, globalThis.location.href);",
    ),
    ["origin-relative URL parsing"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/client/diagnostics.ts",
      'const u = new URL("/api/operation-diagnostic", location.origin);',
    ),
    [],
  );
  assertEquals(
    externalLinkProblems(
      "packages/client/sample.ts",
      "const u = URL.parse(href);",
    ),
    ["URL.parse outside external-links owner"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/ui/components/Sample.tsx",
      "const ok = /^(https?:|blob:)/.test(url);",
    ),
    ["ad-hoc external-URL regex"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/ui/components/Sample.tsx",
      "const ok = /^https?:\\/\\//iu.test(url);",
    ),
    ["ad-hoc external-URL regex"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/client/sample.ts",
      "const ok = /^https?:$/.test(url.protocol);",
    ),
    ["ad-hoc external-URL regex"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/ui/components/Sample.tsx",
      "const ok = /^mailto:/i.test(url);",
    ),
    ["ad-hoc external-URL regex"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/ui/components/Sample.tsx",
      'const ok = ["http:", "https:"].includes(url.protocol);',
    ),
    ["ad-hoc protocol list"],
  );
  assertEquals(
    externalLinkProblems(
      "packages/ui/components/Sample.tsx",
      'const ok = url.protocol === "http:";',
    ),
    ["ad-hoc protocol check"],
  );
  assertEquals(
    externalLinkProblems(
      OWNER,
      `
      export function safeWebUrl(x: string) { return new URL(x, location.href).href; }
    `,
    ).sort(),
    [
      "owner missing export safeBlobUrl",
      "owner missing export safeExternalHref",
      "owner missing export safeLinkDestination",
      "owner missing export safeNewTabHref",
      "owner missing export safeWebOrBlobUrl",
      "owner must not call 2-argument new URL(...)",
      "owner must not reference location",
    ],
  );
  assertEquals(
    consumerWiringProblems(
      "packages/ui/components/Link.tsx",
      "export default function Link() { return null; }",
      "safeLinkDestination",
    ),
    [
      "packages/ui/components/Link.tsx: must import safeLinkDestination from @otk/client",
    ],
  );
  assertEquals(
    consumerWiringProblems(
      "packages/ui/components/Link.tsx",
      'import { safeLinkDestination } from "@otk/client"; export default function Link(href: string) { return safeLinkDestination(href, true); }',
      "safeLinkDestination",
    ),
    [],
  );
});
