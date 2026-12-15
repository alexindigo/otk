// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { MessageFact, NativeSourceFact, PartFact } from "@otk/contract";
import { parseSourceRef, sourceAt } from "../records.ts";

/** A loaded item carries only its reference; the Source read derives it exactly. */
export function reachable(
  loaded: { source?: NativeSourceFact } | object,
  derived: MessageFact | PartFact,
  expected: { origin: "message" | "record"; id: string },
) {
  const source = (loaded as { source?: NativeSourceFact }).source;
  assert(source?.ref, "Loaded item must keep a source reference");
  assertEquals(source.preview, undefined);
  const decoded = parseSourceRef(source.ref);
  assertEquals({ origin: decoded.origin, id: decoded.id }, expected);
  const view = sourceAt(derived, decoded.path);
  assert(view, "Referenced source must stay reachable");
  return view;
}
