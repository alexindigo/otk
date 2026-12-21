// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type MetaRowSettledSnapshot,
  metaRowSettledUnchanged,
  reflowMetaLead,
} from "../components/meta-row-fit.ts";

Deno.test("metadata lead takes its own track only when sharing displaces facts", () => {
  assertEquals(reflowMetaLead(607, 510, 4), true);
  assertEquals(reflowMetaLead(607, 700, 4), false);
  assertEquals(reflowMetaLead(510.5, 510, 4), false);
  assertEquals(reflowMetaLead(607, 510, 1), false);
});

Deno.test("metaRowSettledUnchanged suppresses identical post-fit geometry and re-fits real changes", () => {
  const base: MetaRowSettledSnapshot = {
    available: 140,
    gap: 8,
    children: [
      { width: 80, hidden: false, compact: false, ownLine: false },
      { width: 40, hidden: false, compact: true, ownLine: false },
      { width: 0, hidden: true, compact: false, ownLine: false },
    ],
  };
  assertEquals(metaRowSettledUnchanged(base, { ...base }), true);
  assertEquals(
    metaRowSettledUnchanged(base, {
      ...base,
      available: 140.4,
      children: [
        { width: 80.2, hidden: false, compact: false, ownLine: false },
        base.children[1],
        base.children[2],
      ],
    }),
    true,
  );
  assertEquals(
    metaRowSettledUnchanged(base, { ...base, available: 200 }),
    false,
  );
  assertEquals(
    metaRowSettledUnchanged(base, { ...base, gap: 12 }),
    false,
  );
  assertEquals(
    metaRowSettledUnchanged(base, {
      ...base,
      children: base.children.slice(0, 2),
    }),
    false,
  );
  assertEquals(
    metaRowSettledUnchanged(base, {
      ...base,
      children: [
        { width: 95, hidden: false, compact: false, ownLine: false },
        base.children[1],
        base.children[2],
      ],
    }),
    false,
  );
  assertEquals(
    metaRowSettledUnchanged(base, {
      ...base,
      children: [
        base.children[0],
        { width: 40, hidden: false, compact: false, ownLine: false },
        base.children[2],
      ],
    }),
    false,
  );
  assertEquals(
    metaRowSettledUnchanged(base, {
      ...base,
      children: [
        { width: 80, hidden: false, compact: false, ownLine: true },
        base.children[1],
        base.children[2],
      ],
    }),
    false,
  );
});
