// SPDX-License-Identifier: LGPL-3.0-only
import { nodes, parse, type t } from "./syntax.ts";

type Member = { name: string; optional: boolean; text: string };
export type ContractSymbol =
  | { kind: "type"; name: string; text: string }
  | {
    kind: "interface";
    name: string;
    text: string;
    implementedBy: string | null;
    members: readonly Member[];
  };
export type ContractDifference = {
  kind: "addition" | "breaking" | "error";
  symbol: string;
  member?: string;
  detail: string;
};
export type ApprovedBreak = { symbol: string; member?: string; reason: string };

const regen = "deno run --allow-read scripts/tests/contract-snapshot.ts";

function normalizeType(text: string): string {
  // Normalize trivia between tokens, never whitespace inside literal types.
  return (text.match(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|[\p{ID_Continue}$]+|[^\s]/gu,
  ) ?? [])
    .filter(function token(value) {
      return !value.startsWith("/*") && !value.startsWith("//");
    }).join(" ");
}

function memberShape(member: t.TSTypeElement, source: string): Member {
  const start = member.start!;
  const end = member.end!;
  if (
    member.type === "TSPropertySignature" || member.type === "TSMethodSignature"
  ) {
    const { key } = member;
    const name = key.type === "Identifier"
      ? key.name
      : key.type === "StringLiteral"
      ? key.value
      : source.slice(key.start!, key.end!);
    const signature = source.slice(key.end!, end).replace(/^[\s\]]*\??/, "");
    return {
      name,
      optional: !!member.optional,
      text: normalizeType(source.slice(start, key.start!) + signature).replace(
        / [;,]$/,
        "",
      ),
    };
  }
  return {
    name: member.type === "TSIndexSignature"
      ? "[index]"
      : member.type === "TSConstructSignatureDeclaration"
      ? "new"
      : "[call]",
    optional: false,
    text: normalizeType(source.slice(start, end)).replace(/ [;,]$/, ""),
  };
}

/** Named interfaces let the snapshot track future optional fields individually. */
function assertNamedMethodObjects(syntax: t.File, path: string): void {
  for (const signature of nodes(syntax)) {
    if (
      signature.type !== "TSMethodSignature" &&
      signature.type !== "TSCallSignatureDeclaration" &&
      signature.type !== "TSFunctionType"
    ) continue;
    for (
      const position of [...signature.parameters, signature.typeAnnotation]
    ) {
      if (!position) continue;
      for (const node of nodes(position)) {
        if (node.type === "TSTypeLiteral") {
          throw new Error(
            `${path}:${
              node.loc!.start.line
            }: use a named interface for method input or result objects`,
          );
        }
      }
    }
  }
}

/** Draft 9 G2, G6 and G13: snapshot source declarations, not implementation. */
export function snapshotContract(
  sources: ReadonlyMap<string, string>,
): ContractSymbol[] {
  const symbols: ContractSymbol[] = [];
  for (const [path, source] of sources) {
    const syntax = parse(source, path);
    if (path.startsWith("packages/contract/")) {
      assertNamedMethodObjects(syntax, path);
    }
    for (const statement of syntax.program.body) {
      if (statement.type !== "ExportNamedDeclaration") continue;
      const declaration = statement.declaration;
      if (declaration?.type === "TSTypeAliasDeclaration") {
        symbols.push({
          kind: "type",
          name: declaration.id.name,
          text: normalizeType(
            source.slice(declaration.id.end!, declaration.typeAnnotation.end!),
          ),
        });
      } else if (declaration?.type === "TSInterfaceDeclaration") {
        const tags = [
          ...(statement.leadingComments ?? []),
          ...(declaration.leadingComments ?? []),
        ]
          .flatMap(function implementationTags(comment) {
            if (
              comment.type !== "CommentBlock" || !comment.value.startsWith("*")
            ) return [];
            return [
              ...comment.value.matchAll(
                /@implementedBy\b(?:[^\S\n]+([^\s*]+))?/g,
              ),
            ];
          });
        symbols.push({
          kind: "interface",
          name: declaration.id.name,
          text: normalizeType(
            source.slice(declaration.id.end!, declaration.body.start!),
          ),
          implementedBy: tags.length === 1 ? tags[0][1] ?? null : null,
          members: declaration.body.body.map(function memberSnapshot(member) {
            return memberShape(member, source);
          }).sort(function byMemberName(a, b) {
            return a.name.localeCompare(b.name) || a.text.localeCompare(b.text);
          }),
        });
      }
    }
  }
  return symbols.sort(function bySymbolName(a, b) {
    return a.name.localeCompare(b.name, "en");
  });
}

/** Draft 9 G2 and G6: additions are recordable; changed names are not. */
export function compareContract(
  previous: readonly ContractSymbol[],
  current: readonly ContractSymbol[],
): ContractDifference[] {
  const oldSymbols = new Map(previous.map(function named(symbol) {
    return [symbol.name, symbol];
  }));
  const newSymbols = new Map(current.map(function named(symbol) {
    return [symbol.name, symbol];
  }));
  const result: ContractDifference[] = [];
  for (const old of previous) {
    if (!newSymbols.has(old.name)) {
      result.push({
        kind: "breaking",
        symbol: old.name,
        detail: "removed symbol",
      });
    }
  }
  const seen = new Set<string>();
  for (const next of current) {
    const symbol = next.name;
    if (seen.has(symbol)) {
      result.push({ kind: "error", symbol, detail: "duplicate export" });
    }
    seen.add(symbol);
    const old = oldSymbols.get(symbol);
    if (next.kind === "interface") {
      if (next.implementedBy !== "adapter" && next.implementedBy !== "otk") {
        result.push({
          kind: "error",
          symbol,
          detail: "expected @implementedBy adapter or otk",
        });
      } else if (
        old?.kind === "interface" && old.implementedBy !== next.implementedBy
      ) {
        result.push({
          kind: "error",
          symbol,
          detail: "changed @implementedBy",
        });
      }
    }
    if (!old) {
      result.push({ kind: "addition", symbol, detail: "new symbol" });
    } else if (old.kind !== next.kind || old.text !== next.text) {
      result.push({
        kind: "breaking",
        symbol,
        detail: "changed declaration type",
      });
    }
    if (old?.kind !== "interface" || next.kind !== "interface") continue;
    const visited = new Set<string>();
    for (const before of old.members) {
      const member = before.name;
      if (visited.has(member)) continue;
      visited.add(member);
      const candidates = next.members.filter(function sameMember(after) {
        return after.name === member;
      });
      if (candidates.length === 0) {
        result.push({
          kind: "breaking",
          symbol,
          member,
          detail: "removed member",
        });
      } else {
        const prior = old.members.filter(function sameMember(value) {
          return value.name === member;
        });
        if (JSON.stringify(prior) !== JSON.stringify(candidates)) {
          result.push({
            kind: "breaking",
            symbol,
            member,
            detail: "changed type or optionality",
          });
        }
      }
    }
    for (const after of next.members) {
      const member = after.name;
      if (visited.has(member)) continue;
      visited.add(member);
      const kind = next.implementedBy === "otk" ||
          next.members.every(function optionalOrOther(value) {
            return value.name !== member || value.optional;
          })
        ? "addition"
        : "breaking";
      result.push({ kind, symbol, member, detail: "new member" });
    }
  }
  return result;
}

export function contractSnapshotFailures(
  differences: readonly ContractDifference[],
  approved: readonly ApprovedBreak[],
): string[] {
  const failures: string[] = [];
  for (const { kind, symbol, member, detail } of differences) {
    const target = member === undefined ? symbol : `${symbol}.${member}`;
    if (kind === "addition") {
      failures.push(
        `${target}: ${detail}; snapshot stale: regenerate with \`${regen}\``,
      );
    } else if (
      !approved.some(function matches(record) {
        return record.symbol === symbol && record.member === member &&
          record.reason.trim() !== "";
      })
    ) {
      failures.push(`${kind}: ${target}: ${detail}`);
    }
  }
  return failures;
}

export async function contractSources(
  root = new URL("../../packages/contract/", import.meta.url),
): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  for await (const entry of Deno.readDir(root)) {
    if (entry.isFile && entry.name.endsWith(".ts")) {
      sources.set(
        `packages/contract/${entry.name}`,
        await Deno.readTextFile(new URL(entry.name, root)),
      );
    }
  }
  return sources;
}
