// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { renderContractSnapshot } from "../../scripts/tests/contract-snapshot.ts";
import {
  approvedBreaks,
  contractSnapshotBaseline,
} from "./contract-snapshot-baseline.ts";
import {
  compareContract,
  type ContractDifference,
  contractSnapshotFailures,
  contractSources,
  snapshotContract,
} from "./contract-snapshot.ts";

function shape(source: string) {
  return snapshotContract(new Map([["fixture.ts", source]]));
}

Deno.test("contract snapshot: contract methods must use named interfaces for input and result objects", function testNamedMethodObjects() {
  for (
    const signature of [
      "run(input: { value: string }): void",
      "run(input: Input): { value: string }",
      "run(input: Input): Promise<{ value: string }>",
      "run(input: { value: string } | Input): void",
      "facet: { run(input: Input): Promise<{ value: string }> }",
    ]
  ) {
    const source = `/** @implementedBy otk */
      export interface Port { ${signature} }`;
    assertThrows(
      function snapshotInlineMethod() {
        snapshotContract(new Map([["packages/contract/port.ts", source]]));
      },
      Error,
      "use a named interface",
    );
  }
});

Deno.test("contract snapshot: sorted exports and members preserve type text, literal spaces, and ownership", function testShape() {
  const source = `
    interface Private { hidden: string }
    export type Z = "two  spaces";
    /** Previous prose.
     * @implementedBy adapter
     */
    export interface A<T> extends Private {
      z?(input: { arg: T }): Promise<string>;
      readonly a: T;
      [index: number]: unknown;
    }
  `;
  const baseline = shape(source);
  assertEquals(baseline, [
    {
      kind: "interface",
      name: "A",
      implementedBy: "adapter",
      text: "< T > extends Private",
      members: [
        {
          name: "[index]",
          optional: false,
          text: "[ index : number ] : unknown",
        },
        { name: "a", optional: false, text: "readonly : T" },
        {
          name: "z",
          optional: true,
          text: "( input : { arg : T } ) : Promise < string >",
        },
      ],
    },
    { kind: "type", name: "Z", text: '= "two  spaces"' },
  ]);
  assertEquals(
    compareContract(
      baseline,
      shape(source.replace("arg: T", "arg  :  /* comment */ T")),
    ),
    [],
  );
  assertEquals(
    compareContract(
      baseline,
      shape(source.replace("two  spaces", "two spaces")),
    ),
    [
      { kind: "breaking", symbol: "Z", detail: "changed declaration type" },
    ],
  );
});

Deno.test("contract snapshot: additions and breaking interface changes follow implementation direction", function testDifferences() {
  const baseline = shape(
    "/** @implementedBy adapter */\nexport interface A { p?: string; old: number; }\n/** @implementedBy otk */\nexport interface B {}\nexport type Gone = number;",
  );
  const next = shape(
    "/** @implementedBy adapter */\nexport interface A { p: string; optional?: boolean; required: number; }\n/** @implementedBy otk */\nexport interface B { required: number; }\nexport type New = number;",
  );
  assertEquals(compareContract(baseline, next), [
    { kind: "breaking", symbol: "Gone", detail: "removed symbol" },
    { kind: "breaking", symbol: "A", member: "old", detail: "removed member" },
    {
      kind: "breaking",
      symbol: "A",
      member: "p",
      detail: "changed type or optionality",
    },
    { kind: "addition", symbol: "A", member: "optional", detail: "new member" },
    { kind: "breaking", symbol: "A", member: "required", detail: "new member" },
    { kind: "addition", symbol: "B", member: "required", detail: "new member" },
    { kind: "addition", symbol: "New", detail: "new symbol" },
  ]);
  assertEquals(
    compareContract(
      baseline,
      shape(
        "/** @implementedBy adapter */\nexport interface A { p?: number; old: number; }\n/** @implementedBy otk */\nexport interface B {}\nexport type Gone = number;",
      ),
    ),
    [
      {
        kind: "breaking",
        symbol: "A",
        member: "p",
        detail: "changed type or optionality",
      },
    ],
  );
});

Deno.test("contract snapshot: missing, invalid, duplicate and reversed direction tags are errors", function testTags() {
  const baseline = shape(
    "/** @implementedBy adapter */\nexport interface A {}",
  );
  for (
    const tag of [
      "",
      "/** @implementedBy neither */",
      "/** @implementedBy adapter @implementedBy otk */",
      "/** @implementedBy otk */",
    ]
  ) {
    const failures = compareContract(
      baseline,
      shape(`${tag}\nexport interface A {}`),
    );
    assertEquals(failures.length, 1, tag);
    assertEquals(failures[0].kind, "error", tag);
    assertEquals(failures[0].symbol, "A", tag);
    assertStringIncludes(failures[0].detail, "@implementedBy");
  }
  assertEquals(
    compareContract(
      baseline,
      shape(
        "/** @implementedBy adapter */\nexport interface A {}\n/** @implementedBy adapter */\nexport interface A {}",
      ),
    ),
    [
      { kind: "error", symbol: "A", detail: "duplicate export" },
    ],
  );
});

Deno.test("contract snapshot: exact approved breaks suppress only a breaking/error row and survive regeneration", function testApprovals() {
  const differences: ContractDifference[] = [
    {
      kind: "breaking",
      symbol: "Adapter",
      member: "stop",
      detail: "changed type",
    },
    {
      kind: "breaking",
      symbol: "Adapter",
      member: "start",
      detail: "removed member",
    },
    { kind: "error", symbol: "Owner", detail: "missing tag" },
    { kind: "addition", symbol: "Added", detail: "new symbol" },
  ];
  const approvals = [
    { symbol: "Adapter", member: "stop", reason: "Approved before release" },
    { symbol: "Adapter", reason: "Not a member approval" },
    { symbol: "Adapter", member: "start", reason: " " },
    { symbol: "Owner", reason: "Approved before release" },
    { symbol: "Added", reason: "Additions must be recorded" },
  ];
  assertEquals(contractSnapshotFailures(differences, approvals), [
    "breaking: Adapter.start: removed member",
    "Added: new symbol; snapshot stale: regenerate with `deno run --allow-read scripts/tests/contract-snapshot.ts`",
  ]);
  const generated = renderContractSnapshot(
    shape("export type Named = string;"),
    approvals,
  );
  assertStringIncludes(
    generated,
    '{"kind":"type","name":"Named","text":"= string"}',
  );
  assertStringIncludes(
    generated,
    '{"symbol":"Adapter","member":"stop","reason":"Approved before release"}',
  );
});

Deno.test("contract snapshot repository: no changed or unrecorded members", async function testRepository() {
  const sources = await contractSources();
  const differences = compareContract(
    contractSnapshotBaseline,
    snapshotContract(sources),
  );
  const failures = contractSnapshotFailures(differences, approvedBreaks);
  if (failures.length) throw new Error(`\n${failures.join("\n")}`);
});
