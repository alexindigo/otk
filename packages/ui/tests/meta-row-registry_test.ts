// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch, assertNotMatch } from "@std/assert";
import {
  createMetaRowRegistry,
  fitMetaFrames,
  metaItemCanCompact,
  metaRowElements,
  metaRowSettledUnchanged,
  orderedMetaFrames,
  type RegisteredMetaFrame,
  unownedMetaWidths,
} from "../components/meta-row-fit.ts";

function frameFixture(
  root: HTMLElement,
  index: number,
  input: {
    rank?: number;
    required?: boolean;
    width?: number;
    compact?: number;
  } = {},
) {
  const classes = new Set<string>();
  const element = {
    parentElement: root,
    hidden: false,
    classList: {
      add: (...names: string[]) => names.forEach((name) => classes.add(name)),
      remove: (...names: string[]) =>
        names.forEach((name) => classes.delete(name)),
      contains: (name: string) => classes.has(name),
    },
    getBoundingClientRect: () => ({
      width: classes.has("is-compact")
        ? input.compact ?? input.width ?? 80
        : input.width ?? 80,
    }),
    getClientRects: () => [{}],
    compareDocumentPosition: (other: HTMLElement) =>
      index < positions.get(other)! ? 4 : index > positions.get(other)! ? 2 : 0,
  } as unknown as HTMLElement;
  positions.set(element, index);
  const frame: RegisteredMetaFrame = {
    element,
    rank: () => input.rank,
    required: () => !!input.required,
    canCompact: () => input.compact !== undefined,
  };
  return { frame, element, input };
}
const positions = new WeakMap<HTMLElement, number>();

const read = (file: string) =>
  Deno.readTextFile(new URL(`../components/${file}`, import.meta.url));

Deno.test("W2B: MetaRow fits registered owned frames and exposes declarative keyed items", async () => {
  const source = await read("MetaRow.tsx");
  assertNotMatch(source, /root\.children|querySelector/);
  assert(source.includes("export const MetaRowRegistryContext"));
  assert(source.includes("registry?.register({"));
  assert(source.includes("onCleanup(() => unregister?.())"));
  assertMatch(
    source,
    /canCompact:\s*\(\) =>\s*metaItemCanCompact\(/,
  );
  assert(
    source.includes(
      "() => [props.rank, props.required, props.compact, props.compactInPlace]",
    ),
  );
  assert(source.includes("items?: readonly MetaRowItem[]"));
  assert(
    source.includes(
      "<For each={props.items ?? []} keyed={(item) => item.key}>",
    ),
  );
  assert(source.includes("<MetaRowRegistryContext value={registry}>"));
  assert(source.includes("orderedMetaFrames(root, registry.frames)"));
  assert(source.includes("unownedMetaWidths(root, registered)"));
  assert(source.includes("new Set(metaRowElements(root))"));
  assert(source.includes("resize.observe(item)"));
  assert(source.includes("resize.unobserve(item)"));
  assert(source.includes("mutation.observe(root"));
  assert(source.includes("updateItems = undefined"));
});

Deno.test("W2B: reply footer wraps formerly unranked facts without inventing fixed priorities", async () => {
  const footer = await read("MessageFooter.tsx");
  assertMatch(footer, /<MetaItem>\s*<Clock at=\{props.at!\} \/>/);
  const message = await read("Message.tsx");
  assertMatch(message, /<MetaItem>\s*<TimeValue/);
  assertMatch(message, /<MetaItem>\s*<span>\{label\(\)\}<\/span>/);
  assertMatch(
    message,
    /<MetaItem>\s*<Show\s+when=\{metaTextToken\(fact\(\)\)\}/,
  );
  assertMatch(message, /<MetaItem>\s*<span>interrupted<\/span>/);
  assertMatch(message, /<MetaItem>\{replySource\(source\)\}<\/MetaItem>/);
});

Deno.test("MetaRow registry releases membership and orders attached owned frames, not mount order", () => {
  const root = {} as HTMLElement;
  let notifications = 0;
  const registry = createMetaRowRegistry(() => notifications++);
  const lead = frameFixture(root, 0), tail = frameFixture(root, 1);
  const nested = frameFixture(lead.element, 2);
  const removeTail = registry.register(tail.frame);
  registry.register(nested.frame);
  registry.register(lead.frame);
  assertEquals(notifications, 3);
  assertEquals(orderedMetaFrames(root, registry.frames), [
    lead.frame,
    tail.frame,
  ]);
  removeTail();
  assertEquals(orderedMetaFrames(root, registry.frames), [lead.frame]);
  assertEquals(notifications, 4);
  registry.notify();
  assertEquals(notifications, 5);
  Object.assign(lead.element, { parentElement: null });
  assertEquals(orderedMetaFrames(root, registry.frames), []);
});

Deno.test("registered metadata retains descending rank and reverse DOM tie-break yielding", () => {
  const root = {} as HTMLElement;
  const lead = frameFixture(root, 0, { rank: 1 });
  const middle = frameFixture(root, 1, { rank: 4 });
  const tail = frameFixture(root, 2, { rank: 4 });
  const frames = [lead.frame, middle.frame, tail.frame];
  const fit = (available: number) =>
    fitMetaFrames(frames, { gap: 8, available: () => available });
  assertEquals(fit(168).children.map((item) => item.hidden), [
    false,
    false,
    true,
  ]);
  assertEquals(fit(80).children.map((item) => item.hidden), [
    false,
    true,
    true,
  ]);
  assertEquals(fit(256).children.map((item) => item.hidden), [
    false,
    false,
    false,
  ]);
  lead.input.rank = 8;
  assertEquals(fit(168).children.map((item) => item.hidden), [
    true,
    false,
    false,
  ]);
});

Deno.test("unranked registered facts keep visual index plus one across conditional mounts", () => {
  const root = {} as HTMLElement;
  const clock = frameFixture(root, 0);
  const duration = frameFixture(root, 1);
  const work = frameFixture(root, 2, { rank: 3, required: true });
  const model = frameFixture(root, 3);
  const fit = (frames: RegisteredMetaFrame[], available: number) =>
    fitMetaFrames(frames, { gap: 0, available: () => available }).children.map((
      item,
    ) => item.hidden);
  assertEquals(
    fit([clock.frame, duration.frame, work.frame, model.frame], 160),
    [false, true, false, true],
  );
  // Without earlier conditional facts, the model's original fallback is rank 2,
  // not its former rank 4; it therefore outlasts an optional explicit rank 3.
  work.input.required = false;
  assertEquals(fit([work.frame, model.frame], 80), [true, false]);
});

Deno.test("MetaRow compacts optional frames before required ones and never hides required controls", () => {
  const root = {} as HTMLElement;
  const optional = frameFixture(root, 0, { rank: 1, compact: 20 });
  const required = frameFixture(root, 1, {
    rank: 5,
    required: true,
    compact: 40,
  });
  const frames = [optional.frame, required.frame];
  const fit = (available: number) =>
    fitMetaFrames(frames, { gap: 8, available: () => available }).children;
  assertEquals(fit(108).map((item) => item.compact), [true, false]);
  const narrow = fit(45);
  assertEquals(narrow.map((item) => item.compact), [true, true]);
  assertEquals(narrow.map((item) => item.hidden), [true, false]);
  required.input.required = false;
  assertEquals(fit(20).map((item) => item.hidden), [false, true]);
  optional.input.compact = undefined;
  assertEquals(fit(20)[0].compact, false);
});

Deno.test("MetaRow reflows the visual lead and measures intrinsic width before yielding", () => {
  const root = {} as HTMLElement;
  const lead = frameFixture(root, 0, { rank: 8 });
  const fact = frameFixture(root, 1, { rank: 1 });
  let intrinsic = 0;
  const fitted = fitMetaFrames([lead.frame, fact.frame], {
    available: () => 80,
    gap: 8,
    reflowLead: true,
    intrinsic: (width) => intrinsic = width,
  });
  assertEquals(intrinsic, 168);
  assertEquals(fitted.children.map((item) => item.ownLine), [true, false]);
  assertEquals(fitted.children.map((item) => item.hidden), [false, false]);
  const outsider = frameFixture(root, 2);
  outsider.element.classList.add("is-compact");
  outsider.element.hidden = true;
  fitMetaFrames([lead.frame, fact.frame], { available: () => 0, gap: 8 });
  assertEquals(outsider.element.hidden, true);
  assertEquals(outsider.element.classList.contains("is-compact"), true);
});

Deno.test("MetaRow budgets read-only unowned widths and their gaps before yielding owned frames", () => {
  const root = {
    ownerDocument: { defaultView: { HTMLElement: Object } },
    children: [],
  } as unknown as HTMLElement;
  const required = frameFixture(root, 0, { rank: 1, required: true });
  const optional = frameFixture(root, 1, { rank: 2 });
  const outsider = frameFixture(root, 2);
  const hidden = frameFixture(root, 3);
  hidden.element.hidden = true;
  const noBox = frameFixture(root, 4);
  Object.assign(noBox.element, { getClientRects: () => [] });
  const nonHtml = Object.create(null);
  Object.assign(root, {
    children: Object.freeze([
      required.element,
      optional.element,
      outsider.element,
      hidden.element,
      noBox.element,
      nonHtml,
    ]),
  });
  const frames = [required.frame, optional.frame];
  assertEquals(metaRowElements(root).length, 5);
  const fixedWidths = Object.freeze(unownedMetaWidths(root, frames));
  Object.freeze(outsider.element);
  let intrinsic = 0;
  const options = {
    available: () => 200,
    gap: 8,
    fixedWidths,
    intrinsic: (width: number) => intrinsic = width,
  };
  const fitted = fitMetaFrames(frames, options);
  assertEquals(fitted.children.map((item) => item.hidden), [false, true]);
  assertEquals(intrinsic, 256);
  assertEquals(outsider.element.hidden, false);
  assertEquals(outsider.element.classList.contains("is-compact"), false);
  assertEquals(outsider.element.classList.contains("is-own-line"), false);
  assertEquals(fixedWidths, [80]);
  const fixedOnly = { ...options, fixedWidths: [30, 40] };
  fitMetaFrames([], fixedOnly);
  assertEquals(intrinsic, 78);
});

Deno.test("MetaItem falsy compact faces do not compact required full labels into empty frames", () => {
  const root = {} as HTMLElement;
  for (const compact of [false, null, "", 0, undefined]) {
    const item = frameFixture(root, 0, { required: true, compact: 0 });
    item.frame.canCompact = () => metaItemCanCompact(undefined, compact);
    const result = fitMetaFrames([item.frame], {
      available: () => 10,
      gap: 8,
    });
    assertEquals(result.children[0].compact, false);
    assertEquals(result.children[0].hidden, false);
    assertEquals(metaItemCanCompact(true, compact), true);
  }
  assertEquals(metaItemCanCompact(false, "compact label"), true);
  assertEquals(metaItemCanCompact(false, { face: true }), true);
});

Deno.test("MetaRow settled geometry refits when an unowned sibling changes width", () => {
  const previous = {
    available: 200,
    gap: 8,
    children: [],
    fixedWidths: [40],
  };
  const current = { ...previous, fixedWidths: [80] };
  assertEquals(metaRowSettledUnchanged(previous, current), false);
  assertEquals(
    metaRowSettledUnchanged(previous, { ...current, fixedWidths: [40.3] }),
    true,
  );
  assertEquals(
    metaRowSettledUnchanged(previous, { ...current, fixedWidths: [] }),
    false,
  );
});
