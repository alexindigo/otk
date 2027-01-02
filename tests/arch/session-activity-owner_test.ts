// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { property } from "./syntax.ts";

/** Exact send receipt consumption belongs to delivery, not activity. */
function promptReceiptState(
  path: string,
  operand: string,
  literal?: string,
): boolean {
  return path === "packages/client/session-delivery.ts" &&
    operand === "evidence.receipt.state" && literal === "queued";
}

function activityViolations(path: string, code: string): string[] {
  const source = new Source(code, path);
  const violations: string[] = [];
  for (const node of source.all) {
    if (
      path.startsWith("packages/harness-") && node.type === "ImportDeclaration"
    ) {
      for (const imported of node.specifiers) {
        if (imported.type !== "ImportSpecifier") continue;
        if (
          /^(?:EntityStates?|SessionSupervision|session(?:Work|Transition)|sidebarTimer)$/
            .test(property(imported.imported) ?? "")
        ) {
          violations.push(
            "translate native records instead of importing the OTK activity projection",
          );
        }
      }
    }
    if (node.type !== "BinaryExpression" && node.type !== "LogicalExpression") {
      continue;
    }
    if (path.startsWith("packages/harness-")) continue;
    const left = source.name(node.left) ?? "";
    const right = source.name(node.right) ?? "";
    const a = source.string(node.left), b = source.string(node.right);
    const turnConsumers = new Set([
      "packages/client/turn-path.ts",
      "packages/client/turn-path-collapse.ts",
      "packages/ui/components/tools/ToolFrame.tsx",
      "packages/ui/components/tools/TaskTool.tsx",
    ]);
    if (
      turnConsumers.has(path) &&
      (/(?:^|\.)call\.status$/.test(left) &&
          /^(?:running|pending|streaming)$/.test(b ?? "") ||
        /(?:^|\.)call\.status$/.test(right) &&
          /^(?:running|pending|streaming)$/.test(a ?? ""))
    ) {
      violations.push("consume turn activity instead of raw call status");
    }
    const raw =
      /(?:^|\.)(?:entry|metadata|native|digest|ledger|receipt|operation|viewState)(?:\(\))?\.(?:status|phase|state)(?:\(|$)/;
    const work = /^(?:working|busy|idle|retry|queued|running|reconciling)$/;
    if (
      raw.test(left) && work.test(b ?? "") &&
        !promptReceiptState(path, left, b) ||
      raw.test(right) && work.test(a ?? "") &&
        !promptReceiptState(path, right, a)
    ) {
      violations.push("consume the entity work verdict instead of raw status");
    }
  }
  if (
    path === "packages/ui/components/Reasoning.tsx" &&
    (!/props\.live\s*===\s*true\s*&&\s*props\.part\.time\.end\s*===\s*undefined/
      .test(code) ||
      !/when=\{thinking\(\)\}/.test(code))
  ) {
    violations.push(
      "reasoning animation must consume explicit turn live eligibility",
    );
  }
  return violations;
}

Deno.test("D85: work and notification presentation read the entity projection", async () => {
  const sources = await productionSources();
  const production = [...sources].filter(([path]) =>
    /^(?:packages\/(?:ui|client|harness-[^/]+)\/|web\/src\/)/.test(path) &&
    /\.tsx?$/.test(path) && !path.includes("/tests/")
  );
  assertEquals(
    production.flatMap(([path, code]) =>
      activityViolations(path, code).map((reason) => `${path}: ${reason}`)
    ),
    [],
  );
});

Deno.test("D85 permits borrowing entity lamps and rejects competing activity calculations", () => {
  const path = "packages/ui/components/Fixture.tsx";
  assertEquals(
    activityViolations(
      path,
      "const Run = (entity) => entity.state === 'working';",
    ),
    [],
  );
  assertEquals(
    activityViolations(
      path,
      `
    const Lamp = (entry) => entry.status === 'busy';
    const Run = (receipt) => receipt.phase === 'reconciling';
    const Tab = (ledger) => ledger.phase === 'working';
    const Row = (digest) => digest.phase === 'working';
    const Footer = (viewState) => viewState.status === 'working';
  `,
    ).length,
    5,
  );
  assertEquals(
    activityViolations(
      "packages/harness-example/facts.ts",
      `
    export function translate(native) { return native.status === 'busy' ? ['run'] : []; }
  `,
    ),
    [],
  );
  assertEquals(
    activityViolations(
      "packages/harness-example/surfaces.ts",
      `
    import { sessionTransition as chooseLamp } from '@otk/protocol';
    export { chooseLamp };
  `,
    ).length,
    1,
  );
});

Deno.test("2.481b: turn consumers reject competing call activity without banning historical status labels", () => {
  for (
    const path of [
      "packages/client/turn-path.ts",
      "packages/client/turn-path-collapse.ts",
      "packages/ui/components/tools/ToolFrame.tsx",
      "packages/ui/components/tools/TaskTool.tsx",
    ]
  ) {
    for (const status of ["running", "pending", "streaming"]) {
      for (
        const code of [
          `const live = props.call.status === "${status}";`,
          `const live = "${status}" === part.call.status;`,
        ]
      ) assertEquals(activityViolations(path, code).length, 1);
    }
    assertEquals(
      activityViolations(
        path,
        `const live = props.live;
      const failed = call.status === "error";
      const text = status === "pending" ? "Loading" : "Empty";`,
      ),
      [],
    );
  }
});

Deno.test("2.481b: reasoning must gate its thinking indicator on explicit live eligibility", () => {
  const path = "packages/ui/components/Reasoning.tsx";
  assertEquals(
    activityViolations(
      path,
      `const thinking = () =>
    props.live === true && props.part.time.end === undefined;
    const Icon = () => <Show when={thinking()} />;`,
    ),
    [],
  );
  assertEquals(
    activityViolations(
      path,
      `const thinking = () =>
    props.part.time.end === undefined;
    const Icon = () => <Show when={thinking()} />;`,
    ).length,
    1,
  );
});
