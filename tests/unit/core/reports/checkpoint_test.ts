// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotStrictEquals } from "@std/assert";
import {
  decodeContractCheckpoint,
  encodeContractCheckpoint,
} from "../../../../core/reports/checkpoint.ts";

function unexpectedDiagnostic() {
  throw new Error("unexpected diagnostic");
}

Deno.test("contract checkpoints keep an unrecognized kind and round-trip opaque data", function testCheckpointRoundTrip() {
  const data = { nested: [null, { value: 2 }], text: "unicode \u203d" };
  const input = { kind: "vendor.unrecognized", data };
  const receipt = encodeContractCheckpoint(input, unexpectedDiagnostic);
  assertEquals(receipt, { kind: "contract.checkpoint", value: input });
  const decoded = decodeContractCheckpoint(
    JSON.parse(JSON.stringify(receipt.value)),
  );
  assertEquals(decoded, input);
  assertNotStrictEquals(receipt.value.data, data);
});

for (
  const [label, data] of [
    ["oversize multi-byte data", "\u00e9".repeat(8192)],
    ["non-serializable nested data", { invalid: undefined }],
  ] as const
) {
  Deno.test(`contract checkpoint rejects ${label} with one diagnostic`, function testInvalidCheckpoint() {
    const diagnostics: unknown[] = [];
    let rejected: unknown;
    try {
      encodeContractCheckpoint(
        { kind: "vendor.kind", data },
        function diagnostic(value) {
          diagnostics.push(value);
        },
      );
    } catch (error) {
      rejected = error;
    }
    assertEquals(rejected, {
      outcome: "rejected",
      code: "checkpoint-invalid",
      text: "Adapter checkpoint must be JSON and at most 16 KiB.",
    });
    assertEquals(diagnostics, [rejected]);
  });
}
