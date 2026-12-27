// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { TranscriptPaintWitness } from "@otk/protocol";
import {
  createTranscriptPaintReporter,
  intersectsViewport,
  observeTranscriptPaint,
  shouldAutoResyncPaintDrift,
  transcriptPaintFailed,
} from "../components/transcript-paint.ts";

Deno.test("a replacement report port does not resend the same paint witness", () => {
  const reportPaint = createTranscriptPaintReporter();
  const witness: TranscriptPaintWitness = {
    sessionID: "opcv2-ses_paint",
    temperature: "screen",
    messageCount: 1,
    groupedKeysCount: 1,
    virtualRange: null,
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
  };
  const reports: TranscriptPaintWitness[] = [];
  reportPaint(witness, undefined);
  reportPaint(witness, (value) => reports.push(value));
  reportPaint(witness, (value) => reports.push(value));
  assertEquals(reports, [witness]);
  reportPaint({ ...witness }, (value) => reports.push(value));
  assertEquals(reports, [witness, witness]);
});

Deno.test("settled populated transcript requires an intersecting row", () => {
  const ready = {
    renderableRowCount: 1,
    settled: true,
    loading: false,
    paging: false,
    intersects: false,
  };
  assertEquals(transcriptPaintFailed(ready), true);
  for (
    const exception of [
      { renderableRowCount: 0 },
      { settled: false },
      { loading: true },
      { paging: true },
      { intersects: true },
    ]
  ) {
    assertEquals(transcriptPaintFailed({ ...ready, ...exception }), false);
  }
});

Deno.test("edge contact, zero area and offscreen rows do not intersect", () => {
  const viewport = { left: 0, right: 100, top: 0, bottom: 100 };
  assertEquals(
    intersectsViewport({ ...viewport, top: 98, bottom: 102 }, viewport),
    true,
  );
  assertEquals(
    intersectsViewport({ ...viewport, left: 30, right: 30 }, viewport),
    false,
  );
  assertEquals(
    intersectsViewport({ ...viewport, top: 100, bottom: 120 }, viewport),
    false,
  );
  assertEquals(
    intersectsViewport({ ...viewport, left: 105, right: 110 }, viewport),
    false,
  );
});

Deno.test("paint witness waits for an unchanged blank layout and cancels on invalidation", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  const request = (frame: FrameRequestCallback) => {
    frames.set(++id, frame);
    return id;
  };
  const cancel = (id: number) => frames.delete(id);
  const paint = () => {
    const batch = [...frames.values()];
    frames.clear();
    for (const frame of batch) frame(0);
  };
  let blank: TranscriptPaintWitness | null | undefined = {
    sessionID: "opcv2-ses_paint",
    temperature: "screen",
    messageCount: 1,
    groupedKeysCount: 0,
    virtualRange: null,
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
  };
  const reports: TranscriptPaintWitness[] = [];
  let healthy = 0;
  const observe = () =>
    observeTranscriptPaint(
      () => blank,
      (value) => reports.push(value),
      request,
      cancel,
      () => healthy++,
    );
  const stop = observe();
  paint();
  blank = { ...blank, scrollHeight: 101 };
  paint();
  assertEquals(reports, []);
  stop();
  paint();
  assertEquals(reports, []);
  observe();
  paint();
  paint();
  paint();
  assertEquals(reports, [blank]);
  observe();
  paint();
  blank = undefined;
  paint();
  assertEquals(reports.length, 1);
  assertEquals(healthy, 1);
  observe();
  blank = null;
  paint();
  assertEquals(healthy, 1);
});

Deno.test("a session and row count get one automatic resync per blank episode", () => {
  const key = JSON.stringify(["session-paint", 1]);
  assertEquals(shouldAutoResyncPaintDrift(key, undefined), true);
  assertEquals(shouldAutoResyncPaintDrift(key, key), false);
  assertEquals(
    shouldAutoResyncPaintDrift(JSON.stringify(["session-paint", 2]), key),
    true,
  );
  assertEquals(
    shouldAutoResyncPaintDrift(JSON.stringify(["session-next", 1]), key),
    true,
  );
});

Deno.test("a healthy paint rearms resync; a persistent blank reports after one retry", () => {
  const witness: TranscriptPaintWitness = {
    sessionID: "session-paint",
    temperature: "screen",
    messageCount: 1,
    groupedKeysCount: 1,
    virtualRange: null,
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
  };
  const key = JSON.stringify([witness.sessionID, witness.groupedKeysCount]);
  const frames: FrameRequestCallback[] = [];
  const outcomes: string[] = [];
  let sample: TranscriptPaintWitness | undefined = witness;
  let resyncedKey: string | undefined;
  function observe() {
    observeTranscriptPaint(
      () => sample,
      () => {
        if (shouldAutoResyncPaintDrift(key, resyncedKey)) {
          resyncedKey = key;
          outcomes.push("resync");
          observe();
        } else {
          outcomes.push("report");
        }
      },
      (frame) => frames.push(frame),
      () => {},
      () => {
        resyncedKey = undefined;
        outcomes.push("healthy");
      },
    );
  }

  observe();
  frames.shift()!(0);
  frames.shift()!(0);
  assertEquals(outcomes, ["resync"]);
  sample = undefined;
  frames.shift()!(0);
  assertEquals(outcomes, ["resync", "healthy"]);

  sample = witness;
  observe();
  frames.shift()!(0);
  frames.shift()!(0);
  assertEquals(outcomes, ["resync", "healthy", "resync"]);
  frames.shift()!(0);
  assertEquals(outcomes, ["resync", "healthy", "resync"]);
  frames.shift()!(0);
  assertEquals(outcomes, ["resync", "healthy", "resync", "report"]);
  assertEquals(frames, []);
});

Deno.test("a retired viewport cannot publish an already dispatched blank paint", () => {
  const frames: FrameRequestCallback[] = [];
  const reports: TranscriptPaintWitness[] = [];
  const witness: TranscriptPaintWitness = {
    sessionID: "opcv2-ses_retired",
    temperature: "screen",
    messageCount: 1,
    groupedKeysCount: 1,
    virtualRange: { start: 0, end: 0, mounted: 0 },
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
  };
  const dispose = observeTranscriptPaint(
    () => witness,
    (value) => reports.push(value),
    (frame) => frames.push(frame),
    () => {},
  );
  frames.shift()!(0);
  const dispatched = frames.shift()!;
  dispose();
  dispatched(0);
  assertEquals(reports, []);
  assertEquals(frames, []);
});
