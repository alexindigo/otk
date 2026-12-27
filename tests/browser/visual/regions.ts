// SPDX-License-Identifier: LGPL-3.0-only

export type Rect = readonly [x: number, y: number, w: number, h: number];
export type Regions = Readonly<Record<string, readonly Rect[]>>;

/** Borrow a shared chrome locator only for frames that register its region. */
export function withRegisteredChrome<T>(
  registered: Regions,
  locators: Record<string, T>,
  chrome: Readonly<Record<string, () => T>>,
): Record<string, T> {
  const measured = { ...locators };
  for (const [id, locate] of Object.entries(chrome)) {
    if (registered[id] && !Object.hasOwn(measured, id)) measured[id] = locate();
  }
  return measured;
}

export interface Frame {
  width: number;
  height: number;
  data: Uint8Array;
}
export interface Change {
  count: number;
  bounds: Rect;
}

const name = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export function validateRegions(
  width: number,
  height: number,
  regions: Regions,
) {
  const rects: Rect[] = [];
  for (const [id, parts] of Object.entries(regions)) {
    if (!name.test(id) || id === "unassigned" || !parts.length) {
      throw new Error(`Invalid region: ${id}`);
    }
    for (const rect of parts) {
      const [x, y, w, h] = rect;
      if (
        rect.length !== 4 || !rect.every(Number.isSafeInteger) || x < 0 ||
        y < 0 || w <= 0 || h <= 0 || x + w > width || y + h > height
      ) throw new Error(`Out-of-frame region ${id}: ${rect}`);
      if (
        rects.some(([a, b, c, d]) =>
          x < a + c && a < x + w && y < b + d && b < y + h
        )
      ) {
        throw new Error(`Overlapping region ${id}: ${rect}`);
      }
      rects.push(rect);
    }
  }
}

function validFrame(frame: Frame, width: number, height: number) {
  if (
    frame.width !== width || frame.height !== height ||
    frame.data.length !== width * height * 4
  ) {
    throw new Error(`Expected ${width}x${height} decoded RGBA frame`);
  }
}

/** No alignment, tolerance, alpha normalization or exclusions. Even a gap
 * between two named rectangles belongs to the non-declarable frame remainder. */
export function compareFrames(before: Frame, after: Frame, regions: Regions) {
  const { width, height, data } = after;
  validFrame(before, width, height);
  validFrame(after, width, height);
  validateRegions(width, height, regions);
  const parts = Object.entries(regions).flatMap(([id, rects]) =>
    rects.map(([x, y, w, h]) => ({ id, x, y, right: x + w, bottom: y + h }))
  );
  const changed: Record<string, Change> = Object.create(null);
  let diff: Uint8Array | undefined;
  const old = before.data;
  for (let at = 0; at < data.length; at += 4) {
    if (
      old[at] === data[at] && old[at + 1] === data[at + 1] &&
      old[at + 2] === data[at + 2] && old[at + 3] === data[at + 3]
    ) continue;
    const pixel = at / 4;
    const x = pixel % width, y = Math.floor(pixel / width);
    const id = parts.find((p) =>
      x >= p.x && x < p.right && y >= p.y && y < p.bottom
    )?.id ?? "unassigned";
    const prev = changed[id];
    if (prev) {
      const [a, b, w, h] = prev.bounds;
      const l = Math.min(a, x), t = Math.min(b, y);
      prev.bounds = [
        l,
        t,
        Math.max(a + w, x + 1) - l,
        Math.max(b + h, y + 1) - t,
      ];
      prev.count++;
    } else changed[id] = { count: 1, bounds: [x, y, 1, 1] };
    diff ??= new Uint8Array(data.length);
    diff.set([255, 0, 105, 255], at);
  }
  return { changed, diff };
}

export function crop(frame: Frame, [x, y, width, height]: Rect): Frame {
  const data = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const at = ((y + row) * frame.width + x) * 4;
    data.set(frame.data.subarray(at, at + width * 4), row * width * 4);
  }
  return { width, height, data };
}

export type Registry = Readonly<Record<string, Regions>>;
export function frameKey(scene: string, width: number) {
  return `${scene}@${width}`;
}

/** Parse exactly one newly-added, exact-tree intent. Git status/custody are
 * decided by the caller, never by a directory walk of historical intents. */
export function parseIntent(value: unknown, frames: Registry) {
  if (value && typeof value === "object" && "frames" in value) {
    return parseFrameIntent(value, frames);
  }
  const intent = value as {
    schema: unknown;
    reason: unknown;
    issue?: unknown;
    changes: unknown;
  };
  if (
    !intent ||
    !(intent.schema === 1 &&
        Object.keys(intent).sort().join() === "changes,reason,schema" ||
      intent.schema === 2 &&
        Object.keys(intent).sort().join() === "changes,issue,reason,schema" &&
        typeof intent.issue === "string" && !!intent.issue.trim()) ||
    typeof intent.reason !== "string" ||
    !intent.reason.trim() ||
    !Array.isArray(intent.changes) || !intent.changes.length
  ) {
    throw new Error("Invalid visual intent");
  }
  const expected = new Map<string, Set<string>>();
  for (const entry of intent.changes) {
    if (
      !entry || !(intent.schema === 1
        ? Object.keys(entry).sort().join() === "region,scene,width"
        : Object.keys(entry).sort().join() === "expect,region,scene,width" &&
          typeof entry.expect === "string" && !!entry.expect.trim()) ||
      typeof entry.scene !== "string" || !name.test(entry.scene) ||
      !Number.isSafeInteger(entry.width) || typeof entry.region !== "string"
    ) {
      throw new Error("Invalid visual intent entry");
    }
    const key = frameKey(entry.scene, entry.width);
    if (
      entry.region === "unassigned" ||
      !Object.hasOwn(frames[key] ?? {}, entry.region)
    ) {
      throw new Error(`Unknown visual intent region: ${key}:${entry.region}`);
    }
    if (!expected.has(key)) {
      expected.set(key, new Set());
    }
    const set = expected.get(key)!;
    if (set.has(entry.region)) {
      throw new Error(`Duplicate visual intent: ${key}:${entry.region}`);
    }
    set.add(entry.region);
  }
  return expected;
}

function parseFrameIntent(value: unknown, frames: Registry) {
  const intent = value as {
    issue: string;
    frames: Record<string, Record<string, { expect: string; rects?: Rect[] }>>;
  };
  if (
    Object.keys(intent).sort().join() !== "frames,issue" ||
    typeof intent.issue !== "string" || !intent.issue.trim() ||
    !intent.frames || typeof intent.frames !== "object" ||
    !Object.keys(intent.frames).length
  ) throw new Error("Visual intent needs an issue and a nonempty frames map");
  const expected = new Map<string, Set<string>>();
  for (const [key, entries] of Object.entries(intent.frames)) {
    if (
      !Object.hasOwn(frames, key) || !entries || typeof entries !== "object" ||
      !Object.keys(entries).length
    ) {
      throw new Error(`Invalid visual intent frame: ${key}`);
    }
    for (const [region, entry] of Object.entries(entries)) {
      const path = `scenes.json#frames/${key}/${region}`;
      if (
        !Object.hasOwn(frames[key], region) || region === "unassigned" ||
        !entry ||
        !["expect", "expect,rects"].includes(
          Object.keys(entry).sort().join(),
        ) ||
        typeof entry.expect !== "string" || !entry.expect.trim()
      ) throw new Error(`Invalid visual intent region: ${path}`);
      if (
        Object.hasOwn(entry, "rects") &&
        JSON.stringify(entry.rects) !== JSON.stringify(frames[key][region])
      ) {
        throw new Error(`Copy the declared rects exactly into ${path}`);
      }
    }
    expected.set(key, new Set(Object.keys(entries)));
  }
  return expected;
}

export function staleRegions(
  observed: Readonly<Record<string, Change>>,
  expected: ReadonlySet<string>,
) {
  return [...expected].filter((id) => !Object.hasOwn(observed, id));
}

export function spillSignal(
  { count, bounds }: Change,
  diff: string,
  elements: Readonly<Record<string, Rect>>,
) {
  const [x, y, w, h] = bounds;
  const hits = Object.entries(elements).filter(([, [a, b, c, d]]) =>
    x < a + c && a < x + w && y < b + d && b < y + h
  ).map(([name]) => name).sort();
  return `undeclared: ${count} changed pixels; bounds [${
    bounds.join(", ")
  }]; diff ${diff}` +
    (hits.length ? `; capture elements ${hits.join(", ")}` : "") +
    "; restore the unrelated UI, or declare this area if the change is intentional";
}

export function regionVerdict(
  observed: Readonly<Record<string, Change>>,
  expected: ReadonlySet<string>,
  baseline: { edited: boolean; matchesCapture: boolean } | undefined,
) {
  return [
    ...Object.keys(observed).filter((id) => !expected.has(id)).map((id) => ({
      id,
      reason: "undeclared",
    })),
    ...(baseline?.edited && !expected.size
      ? [{ id: "baseline", reason: "undeclared-baseline-edit" }]
      : []),
    ...(baseline && !baseline.matchesCapture
      ? [{ id: "baseline", reason: "candidate-baseline-mismatch" }]
      : []),
  ];
}
