// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import {
  showActionButtonDescription,
  showActionButtonPendingStatus,
} from "../components/action-button-status.ts";

const inline = { menu: false, ownerStatus: false, onFeedback: false };

Deno.test("ActionButton binds unsettled paint and busy semantics to its native face", async () => {
  const source = await Deno.readTextFile(
    new URL("../components/ActionButton.tsx", import.meta.url),
  );
  assert(source.includes("unsettled?: UnsettledPaint"));
  assert(
    source.includes("const unsettledPaint = () => unsettled(props.unsettled)"),
  );
  assert(source.includes("pending() || !!props.busy || !!props.unsettled"));
  assertMatch(
    source,
    /class:\s*\[\s*props\.location\?\.class \?\? props\.selection\?\.class \?\? props\.class,\s*unsettledPaint\(\)\?\.class,?\s*\]\.filter\(Boolean\)\.join\(" "\) \|\| undefined/,
  );
  assert(source.includes("style: unsettledPaint()?.style"));
  const face = await Deno.readTextFile(
    new URL("../components/ButtonFace.tsx", import.meta.url),
  );
  assertMatch(face, /nativeAttributes\(\(\) => props, \[[^\]]+\]\)/);
  assert(!face.includes('"style"'));
});

Deno.test("ActionButton pending status requires a caller's non-empty label", () => {
  const pending = { ...inline, busy: true };
  assertEquals(showActionButtonPendingStatus(pending), false);
  assertEquals(
    showActionButtonPendingStatus({ ...pending, pendingLabel: "" }),
    false,
  );
  assertEquals(
    showActionButtonPendingStatus({
      ...pending,
      pendingLabel: "Terminating...",
    }),
    true,
  );
  assertEquals(
    showActionButtonPendingStatus({
      ...pending,
      busy: false,
      pendingLabel: "Terminating...",
    }),
    false,
  );
});

Deno.test("ActionButton descriptions preserve an unavailable reason without a pending label", () => {
  const busy = { ...inline, busy: true, unavailable: false };
  assertEquals(showActionButtonDescription(busy), false);
  assertEquals(
    showActionButtonDescription({ ...busy, unavailable: true }),
    true,
  );
  assertEquals(
    showActionButtonDescription({ ...busy, pendingLabel: "Clearing..." }),
    true,
  );
});

Deno.test("ActionButton leaves status and descriptions to their owner", () => {
  for (
    const owner of [
      { menu: true },
      { ownerStatus: true },
      { onFeedback: true },
    ]
  ) {
    const input = {
      ...inline,
      ...owner,
      busy: true,
      pendingLabel: "Working...",
      unavailable: true,
    };
    assertEquals(showActionButtonPendingStatus(input), false);
    assertEquals(showActionButtonDescription(input), false);
  }
});
