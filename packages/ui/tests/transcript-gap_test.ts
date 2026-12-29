// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch } from "@std/assert";
import { transcriptGapIntrinsic } from "../components/transcript-status.ts";

Deno.test("gap block extent uses the shared control token independently of state", async () => {
  const css = await Deno.readTextFile(
    new URL("../components/TranscriptGap.css", import.meta.url),
  );
  assertMatch(
    css,
    /\.otk-transcript-gap\s*\{[^}]*block-size:\s*var\(--control-size\)\s*;/,
  );
});

Deno.test("TranscriptGap intrinsic action width is opt-in so earlier-messages gaps keep existing layout", async () => {
  assertEquals(transcriptGapIntrinsic({}), undefined);
  assertEquals(transcriptGapIntrinsic({ intrinsic: false }), undefined);
  assertEquals(transcriptGapIntrinsic({ intrinsic: true }), true);

  const gapTsx = await Deno.readTextFile(
    new URL("../components/TranscriptGap.tsx", import.meta.url),
  );
  assertMatch(gapTsx, /intrinsic=\{intrinsic\(\)\}/);
  assertMatch(gapTsx, /truncate=\{!intrinsic\(\)\}/);

  const gapCss = await Deno.readTextFile(
    new URL("../components/TranscriptGap.css", import.meta.url),
  );
  assertMatch(
    gapCss,
    /\.otk-transcript-gap\.is-wrapping\s+\.otk-transcript-gap-rule\s*\{[^}]*min-inline-size:\s*0;/,
  );
  assertMatch(
    gapCss,
    /\.otk-transcript-gap-label\s*\{[^}]*white-space:\s*normal;/,
  );

  const viewTsx = await Deno.readTextFile(
    new URL("../components/SessionView.tsx", import.meta.url),
  );
  // Existing earlier-messages gap omits intrinsic.
  assertMatch(
    viewTsx,
    /<TranscriptGap\s+gap=\{gap\}\s+onLoad=\{/,
  );
  // Newer-messages tail failed gap opts in to intrinsic.
  assertMatch(
    viewTsx,
    /<TranscriptGap\s+intrinsic\s+gap=\{\(\) => \(\{[\s\S]*?Newer messages didn't load/,
  );
});
