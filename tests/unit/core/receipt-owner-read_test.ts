// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertInstanceOf, assertRejects } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import { readReceiptOwner } from "../../../core/features/placed-target.ts";
import {
  NativeReadinessPending,
  RoutedHarnessFailure,
} from "../../../core/requests/harness-failure.ts";
import type { RpcContext, SessionTarget } from "../../../core/ws/registry.ts";

function context(ready: { value: boolean }, selected: string[] = []) {
  const target = (id = "default") =>
    ({ sessionAdmission: { instanceID: id } }) as unknown as SessionTarget;
  const owner = {
    get nativeReady() {
      return ready.value;
    },
  };
  return {
    instanceTarget(id?: string) {
      selected.push(id ?? "default");
      return target(id);
    },
    sessionReads: { instances: { get: () => owner } },
  } as unknown as RpcContext;
}
const record = { scope_instance: "pinned" } as Readonly<RequestRecord>;

Deno.test("receipt recovery parks on its pinned owner before that owner is ready", async () => {
  let reads = 0;
  const failure = await assertRejects(
    () =>
      readReceiptOwner(context({ value: false }), record, () => {
        reads++;
        return Promise.resolve("session");
      }),
    NativeReadinessPending,
  );
  assertEquals(failure.harnessID, "pinned");
  assertEquals(reads, 0, "no native read before the owner's readiness");
});

Deno.test("receipt recovery reads through the pinned owner once it is ready", async () => {
  const selected: string[] = [];
  const result = await readReceiptOwner(
    context({ value: true }, selected),
    record,
    (target) => Promise.resolve(target.sessionAdmission?.instanceID),
  );
  assertEquals(result, "pinned");
  assertEquals(selected, ["pinned"]);
});

Deno.test("a lost native read during recovery is routed to the receipt owner", async () => {
  const cause = new OperationFailure(
    "unavailable",
    "native.unavailable",
    undefined,
  );
  const failure = await assertRejects(
    () =>
      readReceiptOwner(
        context({ value: true }),
        record,
        () => Promise.reject(cause),
      ),
    RoutedHarnessFailure,
  );
  assertEquals(failure.harnessID, "pinned");
  assertEquals(failure.outcome, "unavailable");
});

Deno.test("definite recovery failures are not rerouted", async () => {
  const cause = new OperationFailure("rejected", "native.rejected", undefined);
  const failure = await assertRejects(() =>
    readReceiptOwner(
      context({ value: true }),
      record,
      () => Promise.reject(cause),
    )
  );
  assertEquals(failure, cause);
  assertInstanceOf(failure, OperationFailure);
});
