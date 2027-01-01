// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { TooltipPoint } from "../components/surface/help-placement.ts";
import {
  createTooltipSession,
  isPassiveTooltipElement,
  isRelevantScrollTarget,
  movedBeyondDwellJitter,
  readTooltipHelp,
  resolveTooltipTarget,
  sameTooltipHelp,
  shouldAcceptFocusTooltip,
  type TooltipHelp,
} from "../components/surface/tooltip-session.ts";

const document = { defaultView: {} } as Document;

/** Only the DOM contracts used by arbitration, not a browser or DOM emulator. */
class Target extends EventTarget {
  nodeType = 1;
  isConnected = true;
  focusVisible = false;
  ownerDocument = document;
  dataset: Record<string, string> = { otkTooltip: "action" };
  description: string | null;
  constructor(text = "Help", readonly parent?: Target) {
    super();
    this.description = text;
  }
  get element(): HTMLElement {
    return this as unknown as HTMLElement;
  }
  get parentElement(): HTMLElement | null {
    return this.parent?.element ?? null;
  }
  closest(): HTMLElement | null {
    return this.dataset.otkTooltip
      ? this.element
      : this.parent?.closest() ?? null;
  }
  getAttribute(name: string): string | null {
    return name === "aria-description" ? this.description : null;
  }
  contains(node: Node): boolean {
    return node === this.element ||
      !!(node as unknown as Target).parent &&
        this.contains((node as unknown as Target).parent!.element);
  }
  matches(selector: string): boolean {
    return selector === ":focus-visible" && this.focusVisible;
  }
}
function canShow(target: HTMLElement): boolean {
  return target.isConnected;
}
function fixture() {
  const calls: {
    kind: string;
    target?: HTMLElement;
    help?: TooltipHelp;
    reason?: string;
    point?: TooltipPoint;
  }[] = [];
  const timers = new Map<() => void, number>();
  const watches = new Map<HTMLElement, () => void>();
  let hit: EventTarget | null = null;
  const session = createTooltipSession({
    canShow,
    intent: {
      rest() {
        timers.clear();
        timers.set(() => session.rested(), 500);
      },
      cancel() {
        timers.clear();
      },
      leave() {
        session.dismiss();
      },
    },
    hitTest: () => hit,
    watch(target, changed) {
      watches.set(target, changed);
      return () => {
        watches.delete(target);
      };
    },
    onOpen: (target, help, reason, point) =>
      calls.push({ kind: "open", target, help, reason, point }),
    onUpdate: (target, help, reason, point) =>
      calls.push({ kind: "update", target, help, reason, point }),
    onClose: () => calls.push({ kind: "close" }),
  });
  function move(
    target: Target | null,
    moving = false,
    point = { x: 10, y: 20 },
  ) {
    hit = target;
    session.pointer(target, point, moving);
  }
  function settle() {
    const pending = [...timers.keys()];
    timers.clear();
    for (const callback of pending) callback();
  }
  function mutate(target: Target) {
    watches.get(target.element)?.();
  }
  function pointAt(target: Target | null) {
    hit = target;
  }
  function kinds() {
    return calls.map((call) => call.kind);
  }
  return {
    session,
    calls,
    timers,
    watches,
    move,
    settle,
    mutate,
    pointAt,
    kinds,
  };
}

Deno.test("passive tooltip eligibility distinguishes previews and absent help", () => {
  const target = new Target();
  assertEquals(isPassiveTooltipElement(target.element), true);
  target.dataset.otkTooltip = "facts";
  assertEquals(isPassiveTooltipElement(target.element), true);
  target.dataset.otkTooltip = "preview";
  assertEquals(isPassiveTooltipElement(target.element), false);
  delete target.dataset.otkTooltip;
  assertEquals(isPassiveTooltipElement(target.element), false);
});

Deno.test("tooltip resolution selects nearest eligible ancestor including text-node hits", () => {
  const outer = new Target("outer");
  const preview = new Target("preview", outer);
  preview.dataset.otkTooltip = "preview";
  const inner = new Target("inner", preview);
  assertEquals(resolveTooltipTarget(inner, canShow), inner.element);
  inner.isConnected = false;
  assertEquals(resolveTooltipTarget(inner, canShow), outer.element);
  assertEquals(resolveTooltipTarget(preview, canShow), outer.element);
  const text = { nodeType: 3, parentElement: outer.element } as unknown as Node;
  assertEquals(resolveTooltipTarget(text, canShow), outer.element);
  assertEquals(resolveTooltipTarget(null, canShow), undefined);
  assertEquals(resolveTooltipTarget(new EventTarget(), canShow), undefined);
  assertEquals(resolveTooltipTarget(outer, () => false), undefined);
});

Deno.test("tooltip help reads action and complete or partial facts without empty payloads", () => {
  const target = new Target("action");
  assertEquals(readTooltipHelp(target.element), { text: "action" });
  target.description = null;
  assertEquals(readTooltipHelp(target.element), undefined);
  target.dataset = { otkTooltip: "facts", otkHelpName: "Name" };
  assertEquals(readTooltipHelp(target.element), {
    name: "Name",
    details: "",
    source: "",
  });
  target.dataset.otkHelpDetails = "Details";
  target.dataset.otkHelpSource = "Source";
  assertEquals(readTooltipHelp(target.element), {
    name: "Name",
    details: "Details",
    source: "Source",
  });
  delete target.dataset.otkHelpName;
  assertEquals(readTooltipHelp(target.element), undefined);
  target.dataset.otkTooltip = "preview";
  assertEquals(readTooltipHelp(target.element), undefined);
});

Deno.test("tooltip equality compares all fields and payload kinds", () => {
  const facts = { name: "Name", details: "Details", source: "Source" };
  assertEquals(sameTooltipHelp(undefined, undefined), true);
  assertEquals(sameTooltipHelp({ text: "A" }, undefined), false);
  assertEquals(sameTooltipHelp(undefined, facts), false);
  assertEquals(sameTooltipHelp({ text: "A" }, { text: "A" }), true);
  assertEquals(sameTooltipHelp({ text: "A" }, { text: "B" }), false);
  assertEquals(sameTooltipHelp({ text: "A" }, facts), false);
  assertEquals(sameTooltipHelp(facts, { text: "A" }), false);
  assertEquals(sameTooltipHelp(facts, { ...facts }), true);
  for (const field of ["name", "details", "source"]) {
    assertEquals(
      sameTooltipHelp(facts, { ...facts, [field]: "changed" }),
      false,
    );
  }
});

Deno.test("tooltip scroll relevance admits only the owning document, view and ancestors", () => {
  const parent = new Target();
  const target = new Target("help", parent);
  for (const scroll of [document, document.defaultView, parent, target]) {
    assertEquals(isRelevantScrollTarget(scroll, target.element), true);
  }
  for (const scroll of [null, new Target(), new EventTarget()]) {
    assertEquals(isRelevantScrollTarget(scroll, target.element), false);
  }
  assertEquals(isRelevantScrollTarget(document, undefined), false);
});

Deno.test("tooltip focus requires native focus-visible", () => {
  const target = new Target();
  assertEquals(shouldAcceptFocusTooltip(undefined), false);
  assertEquals(shouldAcceptFocusTooltip(target.element), false);
  target.focusVisible = true;
  assertEquals(shouldAcceptFocusTooltip(target.element), true);
});

Deno.test("tooltip session waits for pointer rest and does not restart for descendant over", () => {
  const f = fixture(), target = new Target();
  f.move(target);
  const first = [...f.timers.keys()][0];
  assertEquals([...f.timers.values()], [500]);
  f.move(target);
  assertEquals([...f.timers.keys()], [first]);
  f.move(target, true, { x: 13, y: 20 });
  assertEquals(f.timers.has(first), false);
  assertEquals(f.timers.size, 1);
  assertEquals(f.kinds(), []);
  f.settle();
  assertEquals(f.kinds(), ["open"]);
  f.move(target, true);
  assertEquals(f.kinds(), ["open"]);
  assertEquals(f.timers.size, 0);
  f.session.dispose();
});

Deno.test("tooltip session cancels old candidates, exit and disconnected dwell", () => {
  const f = fixture(), a = new Target("a"), b = new Target("b");
  f.move(a);
  f.move(b);
  f.settle();
  assertEquals(f.calls[0].target, b.element);
  f.move(null);
  assertEquals(f.kinds(), ["open", "close"]);
  f.move(a);
  f.move(null);
  f.settle();
  f.move(a);
  a.isConnected = false;
  f.settle();
  assertEquals(f.kinds(), ["open", "close"]);
});

Deno.test("tooltip session transfers nested and sibling anchors without closing or new dwell", () => {
  const f = fixture(), button = new Target("duration");
  const a = new Target("badge a", button), b = new Target("badge b", button);
  f.move(a);
  f.settle();
  for (const target of [button, b, a]) f.move(target);
  assertEquals(f.kinds(), ["open", "update", "update", "update"]);
  assertEquals(f.calls.map((call) => call.target), [
    a.element,
    button.element,
    b.element,
    a.element,
  ]);
  assertEquals([...f.watches.keys()], [a.element]);
  assertEquals(f.timers.size, 0);
  f.session.dispose();
});

Deno.test("tooltip session no-ops identical content but rebinds equal-help anchor transfers", () => {
  const f = fixture(), a = new Target(), b = new Target();
  f.move(a);
  f.settle();
  f.mutate(a);
  assertEquals(f.kinds(), ["open"]);
  f.move(b);
  assertEquals(f.kinds(), ["open", "update"]);
  assertEquals([...f.watches.keys()], [b.element]);
  f.session.dispose();
});

Deno.test("tooltip session refreshes live content and falls back to ancestor when help vanishes", () => {
  const f = fixture(),
    parent = new Target("duration"),
    badge = new Target("badge", parent);
  f.move(badge);
  f.settle();
  badge.description = "updated";
  f.mutate(badge);
  assertEquals(f.calls.at(-1)?.help, { text: "updated" });
  delete badge.dataset.otkTooltip;
  f.mutate(badge);
  assertEquals(f.kinds(), ["open", "update", "update"]);
  assertEquals(f.calls.at(-1)?.target, parent.element);
  parent.description = null;
  f.mutate(parent);
  assertEquals(f.kinds(), ["open", "update", "update", "close"]);
  assertEquals(f.watches.size, 0);
});

Deno.test("tooltip session ignores unrelated scroll and reconciles compensated ancestor scroll in place", () => {
  const f = fixture(),
    parent = new Target(),
    target = new Target("help", parent);
  f.move(target);
  f.settle();
  f.session.scroll(new Target());
  assertEquals(f.kinds(), ["open"]);
  f.session.scroll(parent);
  assertEquals(f.kinds(), ["open", "update"]);
  const sibling = new Target("new hit", parent);
  f.pointAt(sibling);
  f.session.scroll(document);
  assertEquals(f.calls.at(-1)?.target, sibling.element);
  f.pointAt(null);
  f.session.scroll(parent);
  assertEquals(f.kinds(), ["open", "update", "update", "close"]);
});

Deno.test("tooltip session scroll reconciles pending dwell without reopening after exit", () => {
  const f = fixture(), target = new Target();
  f.move(target);
  f.pointAt(null);
  f.session.scroll(document);
  f.settle();
  assertEquals(f.kinds(), []);
  f.move(target);
  f.session.scroll(document);
  f.settle();
  assertEquals(f.kinds(), ["open"]);
  f.session.dispose();
});

Deno.test("2.424: same-target scroll preserves pending dwell and transfers restart it", () => {
  const f = fixture(), a = new Target("a"), b = new Target("b");
  f.move(a);
  const first = [...f.timers.keys()][0];
  for (let repeat = 0; repeat < 4; repeat++) f.session.scroll(document);
  assertEquals([...f.timers.keys()], [first]);
  f.pointAt(b);
  f.session.scroll(document);
  assertEquals(f.timers.has(first), false);
  const second = [...f.timers.keys()][0];
  f.session.scroll(document);
  assertEquals([...f.timers.keys()], [second]);
  f.settle();
  assertEquals(f.calls[0].target, b.element);
  f.session.dispose();
});

Deno.test("2.424: same-target micro-jitter preserves dwell from its original point", () => {
  const f = fixture(), target = new Target();
  f.move(target);
  const first = [...f.timers.keys()][0];
  for (const x of [11, 10, 12]) {
    f.session.pointer(target, { x, y: 20 }, true);
    assertEquals([...f.timers.keys()], [first]);
  }
  f.session.pointer(target, { x: 13, y: 20 }, true);
  assertEquals(f.timers.has(first), false);
  f.settle();
  assertEquals(f.kinds(), ["open"]);
  f.session.dispose();
});

Deno.test("2.424: dwell jitter uses radial distance and includes the threshold", () => {
  const origin = { x: 10, y: 20 };
  assertEquals(movedBeyondDwellJitter(undefined, origin), true);
  assertEquals(movedBeyondDwellJitter(origin, origin), false);
  assertEquals(movedBeyondDwellJitter(origin, { x: 12, y: 20 }), false);
  assertEquals(movedBeyondDwellJitter(origin, { x: 10, y: 18 }), false);
  assertEquals(movedBeyondDwellJitter(origin, { x: 12, y: 22 }), true);
  assertEquals(movedBeyondDwellJitter(origin, { x: 13, y: 20 }), true);
  assertEquals(movedBeyondDwellJitter(origin, { x: 13, y: 20 }, 3), false);
});

Deno.test("tooltip session ignores programmatic focus and blur while pointer help is active", () => {
  const f = fixture(),
    target = new Target("pointer"),
    other = new Target("focus");
  f.move(target);
  f.settle();
  f.session.focus(other);
  f.session.blur(other);
  assertEquals(f.kinds(), ["open"]);
  assertEquals(f.calls[0].reason, "pointer");
  f.session.dispose();
});

Deno.test("tooltip session admits keyboard immediately and closes only the matching focus owner", () => {
  const f = fixture(), target = new Target(), other = new Target("other");
  target.focusVisible = true;
  f.session.focus(target);
  assertEquals(f.kinds(), ["open"]);
  assertEquals(f.calls[0].reason, "keyboard");
  f.session.blur(other);
  f.session.pointerOut(null);
  assertEquals(f.kinds(), ["open"]);
  f.session.blur(target);
  assertEquals(f.kinds(), ["open", "close"]);
  f.session.focus(target);
  f.session.scroll(new Target());
  assertEquals(f.kinds(), ["open", "close", "open"]);
  f.session.scroll(document);
  assertEquals(f.kinds(), ["open", "close", "open", "close"]);
});

Deno.test("tooltip session keyboard transfer cancels pointer dwell and pointer can reclaim ownership", () => {
  const f = fixture(), a = new Target("pointer"), b = new Target("keyboard");
  b.focusVisible = true;
  f.move(a);
  f.session.focus(b);
  f.settle();
  assertEquals(f.kinds(), ["open"]);
  f.move(a);
  f.session.blur(b);
  assertEquals(f.kinds(), ["open", "update"]);
  f.session.pointerOut(b);
  assertEquals(f.kinds(), ["open", "update"]);
  f.session.pointerOut(null);
  assertEquals(f.kinds(), ["open", "update", "close"]);
});

Deno.test("tooltip session explicit dismissal resets pending and visible lifetimes", () => {
  const f = fixture(), target = new Target();
  f.move(target);
  f.session.dismiss();
  f.settle();
  assertEquals(f.kinds(), []);
  f.move(target);
  f.settle();
  f.session.dismiss();
  f.session.dismiss();
  assertEquals(f.kinds(), ["open", "close"]);
  assertEquals(f.watches.size, 0);
});

Deno.test("tooltip session native closure synchronizes without recursive close and dispose fences callbacks", () => {
  const f = fixture(), target = new Target();
  f.move(target);
  f.settle();
  f.session.closed();
  assertEquals(f.kinds(), ["open"]);
  assertEquals(f.watches.size, 0);
  f.move(new Target());
  f.settle();
  assertEquals(f.kinds(), ["open", "open"]);
  f.session.dispose();
  f.move(target);
  target.focusVisible = true;
  f.session.focus(target);
  f.settle();
  assertEquals(f.kinds(), ["open", "open", "close"]);
  assertEquals(f.timers.size, 0);
});

Deno.test("tooltip session forwards pointer coordinates for pointer opens/transfers and omits point for keyboard", () => {
  const f = fixture(), a = new Target("first"), b = new Target("second");
  f.move(a, false, { x: 140, y: 80 });
  f.move(a, true, { x: 141, y: 81 });
  f.settle();
  assertEquals(f.calls.at(-1), {
    kind: "open",
    target: a.element,
    help: { text: "first" },
    reason: "pointer",
    point: { x: 141, y: 81 },
  });

  f.move(b, false, { x: 320, y: 95 });
  assertEquals(f.calls.at(-1), {
    kind: "update",
    target: b.element,
    help: { text: "second" },
    reason: "pointer",
    point: { x: 320, y: 95 },
  });

  f.session.dismiss();
  a.focusVisible = true;
  f.session.focus(a);
  assertEquals(f.calls.at(-1), {
    kind: "open",
    target: a.element,
    help: { text: "first" },
    reason: "keyboard",
    point: undefined,
  });
  f.session.dispose();
});

Deno.test("tooltip session updates when pointer and keyboard modalities switch on the same target", () => {
  const f = fixture(), target = new Target("same");
  target.focusVisible = true;
  f.session.focus(target);
  assertEquals(f.calls.at(-1), {
    kind: "open",
    target: target.element,
    help: { text: "same" },
    reason: "keyboard",
    point: undefined,
  });

  f.move(target, false, { x: 250, y: 120 });
  assertEquals(f.calls.at(-1), {
    kind: "update",
    target: target.element,
    help: { text: "same" },
    reason: "pointer",
    point: { x: 250, y: 120 },
  });

  // Moving on the same target while staying in pointer mode does not churn updates.
  f.move(target, true, { x: 260, y: 122 });
  assertEquals(f.kinds(), ["open", "update"]);

  // Switching back from pointer to keyboard on the same target triggers an update with undefined point.
  f.session.focus(target);
  assertEquals(f.calls.at(-1), {
    kind: "update",
    target: target.element,
    help: { text: "same" },
    reason: "keyboard",
    point: undefined,
  });
  f.session.dispose();
});
