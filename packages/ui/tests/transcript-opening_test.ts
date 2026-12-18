// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { transcriptOpeningReady } from "../components/transcript-opening.ts";

Deno.test("transcriptOpeningReady opens whenever rows exist or syncState is live", () => {
  // Painted rows open immediately regardless of syncState, loading, or continuity.
  assertEquals(
    transcriptOpeningReady({
      loading: true,
      continuity: "loading",
      syncState: "idle",
      messageIDs: ["held"],
    }),
    true,
  );
  assertEquals(
    transcriptOpeningReady({
      loading: false,
      continuity: "ready",
      syncState: "cached",
      messageIDs: ["cached-1"],
    }),
    true,
  );
  assertEquals(
    transcriptOpeningReady({
      loading: false,
      continuity: "missing",
      syncState: "cached",
      messageIDs: ["retained-1"],
    }),
    true,
  );
  // Empty transcripts open only once live (or ready without syncState).
  assertEquals(
    transcriptOpeningReady({
      loading: false,
      continuity: "ready",
      syncState: "live",
      messageIDs: [],
    }),
    true,
  );
  assertEquals(
    transcriptOpeningReady({
      loading: true,
      continuity: "loading",
      syncState: "idle",
      messageIDs: [],
    }),
    false,
  );
  assertEquals(
    transcriptOpeningReady({
      loading: false,
      continuity: "ready",
      syncState: "cached",
      messageIDs: [],
    }),
    false,
  );
  assertEquals(
    transcriptOpeningReady({
      loading: false,
      continuity: "missing",
      syncState: "idle",
      messageIDs: [],
    }),
    false,
  );
  // Fallback mode without syncState.
  assertEquals(
    transcriptOpeningReady({
      loading: false,
      continuity: "ready",
      messageIDs: [],
    }),
    true,
  );
  assertEquals(
    transcriptOpeningReady({
      loading: true,
      continuity: "loading",
      messageIDs: [],
    }),
    false,
  );
  assertEquals(
    transcriptOpeningReady({
      loading: false,
      continuity: "missing",
      messageIDs: [],
    }),
    false,
  );
});
