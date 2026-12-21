// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { literal, property, type t } from "./syntax.ts";

const owner = "packages/harness/serving-turn.ts";
const phases = "core/startup-phases.ts";
const rawWake = new Set([
  "setImmediate",
  "setTimeout",
  "setInterval",
  "queueMicrotask",
  "requestIdleCallback",
  "yieldStartupTurn",
  "handoffServingTurn",
]);
const producerNames = new Set([
  "startupPacket",
  "publishWorkerHistory",
  "publishHistory",
  "durableSeed",
  "prepareLearn",
  "prepareProjectOrderEvidence",
  "publishProjectSlices",
  "seedNative",
  "writeRank",
  "applyStartupChunks",
  "runStartupGenerator",
  "reconcileDependencyOwners",
  "refreshTerminalOwners",
  "startupInventory",
]);

function nodeName(node: t.Node): string | undefined {
  if (node.type === "ClassPrivateMethod") return node.key.id.name;
  if (node.type === "ClassMethod" || node.type === "ObjectMethod") {
    return property(node.key);
  }
  if (
    node.type === "FunctionDeclaration" || node.type === "FunctionExpression"
  ) {
    return node.id?.name;
  }
  if (node.type === "VariableDeclarator") return property(node.id);
}

function insideProducer(source: Source, at: t.Node): boolean {
  if (/^packages\/harness\/startup-[^/]+\.ts$/.test(source.path)) return true;
  let node: t.Node | undefined = at;
  while (node) {
    const name = nodeName(node);
    if (name && producerNames.has(name)) return true;
    node = source.parent.get(node);
  }
  return false;
}

function isServingSubmission(source: Source, callee: t.Node): boolean {
  const target = source.imported(callee);
  return target?.name === "runServingTurn" &&
    (target.module === "@otk/harness" ||
      target.module.endsWith("/serving-turn.ts"));
}

function usesTurnAssertion(source: Source, scope: t.Node | undefined): boolean {
  if (!scope) return false;
  return source.all.some((node) => {
    if (node.type !== "CallExpression" || source.function(node) !== scope) {
      return false;
    }
    const target = source.imported(node.callee);
    return target?.name === "assertServingTurn" &&
      (target.module === "@otk/harness" ||
        target.module.endsWith("/serving-turn.ts")) &&
      source.live(node);
  });
}

function servingTurnViolations(text: string, path: string): string[] {
  if (!/\.[cm]?[jt]sx?$/.test(path)) return [];
  if (
    !/(?:serving|startup|catchup|seed|setImmediate|setTimeout|setInterval|queueMicrotask|requestIdleCallback|timer)/i
      .test(text)
  ) return [];
  const source = new Source(text, path);
  const out: string[] = [];
  for (const node of source.all) {
    const at = `${path}:${node.loc?.start.line}`;
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration"
    ) {
      if (
        path !== owner &&
        node.specifiers.some((spec) =>
          (spec.type === "ImportSpecifier" &&
            /^(?:yieldStartupTurn|handoffServingTurn)$/.test(
              property(spec.imported) ?? "",
            )) ||
          (spec.type === "ExportSpecifier" &&
            /^(?:yieldStartupTurn|handoffServingTurn)$/.test(
              property(spec.local) ?? "",
            ))
        )
      ) out.push(`${at}: startup handoff may not be imported or re-exported`);
    }
    if (node.type === "NewExpression" && path !== owner) {
      const name = source.imported(node.callee)?.name ?? property(node.callee);
      if (name === "ServingTurnScheduler") {
        out.push(`${at}: only the serving owner may construct its scheduler`);
      }
    }
    if (
      node.type !== "CallExpression" && node.type !== "OptionalCallExpression"
    ) continue;
    const callee = node.callee;
    const imported = source.imported(callee);
    const name = imported?.name ?? property(source.value(callee) ?? callee);
    if (isServingSubmission(source, callee)) {
      const work = source.value(node.arguments[0]);
      if (work && "async" in work && work.async) {
        out.push(`${at}: serving turns must not admit an async callback`);
      }
    }
    if (
      path !== owner && name && rawWake.has(name) &&
      (name === "yieldStartupTurn" || name === "handoffServingTurn" ||
        insideProducer(source, node)) &&
      !(callee.type === "Identifier" && callee.name === name &&
        source.binding(name, callee) && !imported &&
        source.value(callee) === callee)
    ) {
      out.push(`${at}: background serving work may not schedule its own wake`);
    }
    const marker = literal(node.arguments[0]);
    if (
      path !== phases && marker &&
      /^index:(?:history-slice|seed-(?:prepare|install))-(?:start|end)$/.test(
        marker,
      ) &&
      !(path === "core/index/store.ts" && name === "diagnostics" &&
        insideProducer(source, node) &&
        (marker.endsWith("-end") ||
          usesTurnAssertion(source, source.function(node))))
    ) {
      out.push(
        `${at}: serving slice telemetry may not bypass the measured boundary`,
      );
    }
  }
  return out;
}

Deno.test("the serving-turn audit follows raw timer aliases without blocking deadlines or local methods", function resolvesWakeAliases() {
  const text = `const raw = globalThis.setTimeout;
async function prepareLearn() { await new Promise(raw); raw(next, 0); }
function seedNative(setTimeout: () => void) { setTimeout(); }
function retryTransport() { raw(retry, 1000); }`;
  assertEquals(servingTurnViolations(text, "core/example.ts"), [
    "core/example.ts:2: background serving work may not schedule its own wake",
  ]);
});

Deno.test("the serving-turn audit refuses an async owning callback", function refusesAsyncSlice() {
  const text = `import { runServingTurn as submit } from "@otk/harness";
const wait = async () => await workerAck();
submit(wait);
submit(() => planRows());`;
  assertEquals(servingTurnViolations(text, "core/example.ts"), [
    "core/example.ts:3: serving turns must not admit an async callback",
  ]);
});

Deno.test("the serving-turn audit rejects scheduling from multiple background producers", function rejectsBypasses() {
  const text = `import * as clock from "node:timers/promises";
import { yieldStartupTurn as privateWake } from "@otk/harness";
import { ServingTurnScheduler as OtherOwner } from "./serving-turn.ts";
const later = clock.setImmediate;
new OtherOwner();
async function publishHistory() { await later(); }
function seedNative() { queueMicrotask(continueWork); }
function transportDeadline() { setTimeout(abort, 100); }
section?.(\`index:seed-install-start\`, 0);`;
  assertEquals(servingTurnViolations(text, "core/example.ts"), [
    "core/example.ts:2: startup handoff may not be imported or re-exported",
    "core/example.ts:5: only the serving owner may construct its scheduler",
    "core/example.ts:6: background serving work may not schedule its own wake",
    "core/example.ts:7: background serving work may not schedule its own wake",
    "core/example.ts:9: serving slice telemetry may not bypass the measured boundary",
  ]);
});

Deno.test("production startup producers do not schedule their own serving slices", async function oneServingOwner() {
  const sources = await productionSources();
  const errors = [...sources].flatMap(([path, text]) =>
    servingTurnViolations(text, path)
  );
  assertEquals(errors, []);
  assertEquals(sources.has(owner), true, "the serving-turn owner is missing");
  const seed = new Source(sources.get(phases)!, phases);
  assertEquals(
    seed.all.some((node) =>
      nodeName(node) === "beginSeedSlice" && usesTurnAssertion(seed, node)
    ),
    true,
    "seed slice entry must reject execution outside the shared owner",
  );
});
