// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { reflowMetaLead } from "../components/meta-row-fit.ts";

Deno.test("metadata lead takes its own track only when sharing displaces facts", () => {
  assertEquals(reflowMetaLead(607, 510, 4), true);
  assertEquals(reflowMetaLead(607, 700, 4), false);
  assertEquals(reflowMetaLead(510.5, 510, 4), false);
  assertEquals(reflowMetaLead(607, 510, 1), false);
});
