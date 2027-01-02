// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import {
  actionButtonDescriptionMode,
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
    source.includes("nativeButton() ? undefined : unsettled(props.unsettled)"),
  );
  assert(
    source.includes("unsettled={nativeButton() ? props.unsettled : undefined}"),
  );
  assert(source.includes("badge={nativeButton() ? props.badge : undefined}"));
  assert(source.includes("pending() || !!props.busy || !!props.unsettled"));
  assertMatch(
    source,
    /class:\s*\[\s*props\.location\?\.class \?\? props\.selection\?\.class \?\? props\.class,\s*props\.menuItem\?\.class,\s*unsettledPaint\(\)\?\.class,?\s*\]\.filter\(Boolean\)\.join\(" "\) \|\| undefined/,
  );
  assert(source.includes("style: unsettledPaint()?.style"));
  const face = await Deno.readTextFile(
    new URL("../components/ButtonFace.tsx", import.meta.url),
  );
  assertMatch(face, /nativeAttributes\(\(\) => props, \[[^\]]+\]\)/);
  assert(face.includes('"style"'));
  assert(face.includes("buttonFaceStyle(props.style, paint()?.style)"));
  assert(
    face.includes('aria-busy={props["aria-busy"] ?? paint()?.["aria-busy"]}'),
  );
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
    assertEquals(actionButtonDescriptionMode({ ...input, slot: true }), "none");
  }
});

Deno.test("ActionButton slots keep pending feedback visible and unavailable reasons screen-readable", () => {
  const ready = { ...inline, busy: false, unavailable: false };
  assertEquals(actionButtonDescriptionMode(ready), "none");
  assertEquals(
    actionButtonDescriptionMode({ ...ready, unavailable: true }),
    "inline",
  );
  const pending = { ...ready, busy: true, pendingLabel: "Clearing..." };
  assertEquals(actionButtonDescriptionMode(pending), "inline");
  assertEquals(actionButtonDescriptionMode({ ...pending, slot: true }), "none");
  assertEquals(showActionButtonPendingStatus({ ...pending, slot: true }), true);
  assertEquals(
    actionButtonDescriptionMode({ ...ready, slot: true, unavailable: true }),
    "sr-only",
  );
  assertEquals(
    actionButtonDescriptionMode({ ...pending, slot: true, unavailable: true }),
    "sr-only",
  );
});
