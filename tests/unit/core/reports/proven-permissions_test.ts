// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { HarnessCore } from "@otk/harness";
import type { ReportBridge } from "../../../../core/reports/bridge.ts";
import {
  bindReportedReads,
  provenReportedPermissions,
} from "../../../../core/reports/reads.ts";

function reporting(
  views: ReturnType<ReportBridge["requestViews"]>,
  covered: boolean,
) {
  const core = {} as HarnessCore;
  const bridge = {
    requestViews: () => views,
    requestsCovered: () => covered,
  } as unknown as ReportBridge;
  bindReportedReads(core, () => bridge);
  return core;
}
const permission = {
  op: "permission.upsert",
  request: { id: "per_1", sessionID: "ses_1" },
} as unknown as Extract<
  ReturnType<ReportBridge["requestViews"]>[number],
  { op: "permission.upsert" }
>;

Deno.test("an empty projection without complete coverage is not absence", () => {
  assertEquals(
    provenReportedPermissions(reporting([], false), "ses_1"),
    undefined,
  );
});

Deno.test("an empty projection with complete coverage is typed absence", () => {
  assertEquals(provenReportedPermissions(reporting([], true), "ses_1"), []);
});

Deno.test("positive permission evidence is usable before coverage completes", () => {
  assertEquals(
    provenReportedPermissions(reporting([permission], false), "ses_1"),
    [permission.request],
  );
});

Deno.test("a core without reports has no projection", () => {
  assertEquals(
    provenReportedPermissions({} as HarnessCore, "ses_1"),
    undefined,
  );
});
