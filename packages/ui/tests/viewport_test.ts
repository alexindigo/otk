// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { TranscriptInsertion } from "@otk/client";
import {
  acquireViewport,
  followViewport,
  shouldCompensateTail,
  type ViewportPosition,
} from "../components/viewport.ts";

Deno.test("viewport rejects an ineligible row at capture, remap and navigation", async () => {
  await viewportFixture(async ({ pane, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    const retained: string[] = [];
    const anchorable = (key: string) => key !== "gap";
    const unregister = owner.register({
      id: "rows",
      depth: 1,
      anchorable,
      anchor: (eligible?: typeof anchorable) => ({
        key: ["gap", "reply"].find(eligible ?? (() => true))!,
        offset: 0,
      }),
      resolve: () => 400,
      retain: ({ key }) => {
        retained.push(key);
        return () => {};
      },
    });
    try {
      owner.input(400);
      for (let i = 0; i < 4; i++) flush();
      assertEquals(retained, ["reply"]);
      owner.remap("rows", () => ({ key: "gap", offset: 0 }));
      const positioned = owner.navigate(() => ({
        start: 400,
        end: 420,
        measured: true,
        anchor: { id: "rows", key: "gap", start: 400 },
      }), { intent: "user" });
      for (let i = 0; i < 4; i++) flush();
      await positioned;
      assertEquals(retained, ["reply", "reply"]);
    } finally {
      unregister();
      lease.release();
    }
  });
});

Deno.test("scrollbar input retires follow and commits proportional navigation through the position owner", async () => {
  await viewportFixture(async ({ pane, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    try {
      owner.input(400);
      flush();
      await Promise.resolve();
      assertEquals(pane.scrollTop, 400);
      assertEquals(owner.snapshot().scrollTop, 400);
      assertEquals(owner.following(), false);
      owner.input(900);
      flush();
      await Promise.resolve();
      assertEquals(owner.following(), true);
      assertEquals(owner.snapshot().scrollTop, 900);
    } finally {
      lease.release();
    }
  });
});

Deno.test("automatic measured positioning does not take follow intent", async () => {
  await viewportFixture(async ({ pane, height, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    try {
      const positioned = owner.navigate(() => ({
        start: 200,
        end: 220,
        measured: true,
      }), { align: "start" });
      flush();
      await positioned;
      assertEquals(pane.scrollTop, 200);
      assertEquals(owner.following(), true);
      owner.transaction(() => height(1072));
      assertEquals(pane.scrollTop, 972);
    } finally {
      lease.release();
    }
  });
});

Deno.test("a measured reveal at the tail keeps its own anchor through growth and non-scroll input", async () => {
  await viewportFixture(async ({ pane, height, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    let start = 915;
    const unregister = owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key: "reader", offset: pane.scrollTop }),
      resolve: (anchor) =>
        (anchor.key === "reveal" ? start : 0) + anchor.offset,
    });
    try {
      const revealed = owner.navigate(() => ({
        start,
        end: start + 20,
        measured: true,
        anchor: { id: "rows", key: "reveal", start },
      }), { intent: "user" });
      flush();
      await revealed;
      assertEquals(owner.following(), false);
      assertEquals(pane.scrollTop, 900);
      // An automatic reveal cannot replace that reading position.
      const automatic = owner.navigate(() => ({
        start: 200,
        end: 220,
        measured: true,
      }));
      flush();
      await automatic;
      assertEquals(pane.scrollTop, 900);
      // An unrelated press is not a request to scroll or to re-anchor.
      pane.dispatchEvent(new Event("pointerdown"));
      owner.transaction(() => height(1072));
      assertEquals(pane.scrollTop, 900);
      owner.transaction(() => {
        start += 72;
        height(1144);
      });
      assertEquals(start - pane.scrollTop, 15);
      const latest = owner.latest(async () => {});
      await Promise.resolve();
      flush();
      await latest;
      assertEquals(pane.scrollTop, 1044);
      assertEquals(owner.following(), true);
    } finally {
      unregister();
      lease.release();
    }
  });
});

Deno.test("current return-source acquisition retains ordinary measured restoration", async () => {
  await viewportFixture(async ({ pane, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    try {
      let applied = false;
      const work = owner.restore(async () => {}, async () => {
        applied = true;
        owner.keepAnchor();
        await owner.navigate(
          () => ({ start: 200, end: 250, measured: true }),
          { align: "start" },
        );
      });
      await Promise.resolve();
      flush();
      await work;
      assertEquals(applied, true);
      assertEquals(pane.scrollTop, 200);
      assertEquals(owner.following(), false);
    } finally {
      lease.release();
    }
  });
});

for (const order of ["latest-first", "acquisition-first"]) {
  Deno.test(`pending return-source acquisition is superseded by latest: ${order}`, async () => {
    await viewportFixture(async ({ pane, flush }) => {
      const lease = acquireViewport(pane), owner = lease.owner;
      const prepare = Promise.withResolvers<void>(),
        ready = Promise.withResolvers<void>();
      let signal!: AbortSignal, restored = 0;
      const restore = (owner as typeof owner & {
        restore?(
          ready: (signal: AbortSignal) => Promise<void>,
          apply: () => Promise<void>,
        ): Promise<void>;
      }).restore;
      try {
        assert(
          restore,
          "The viewport intent owner must arbitrate restoration acquisition",
        );
        const pending = restore((value) => {
          signal = value;
          return prepare.promise;
        }, () => {
          restored++;
          owner.keepAnchor();
          pane.scrollTop = 200;
          return Promise.resolve();
        });
        const latest = owner.latest(() => ready.promise);
        assertEquals(signal.aborted, true);
        if (order === "acquisition-first") {
          prepare.resolve();
          await pending;
        }
        ready.resolve();
        await Promise.resolve();
        flush();
        await latest;
        prepare.resolve();
        await pending;
        flush();
        assertEquals(
          restored,
          0,
          "An older continuation cannot pause follow or restore a source",
        );
        assertEquals(owner.following(), true);
        assertEquals(pane.scrollTop, 900);
      } finally {
        prepare.resolve();
        ready.resolve();
        lease.release();
      }
    });
  });
}

for (const supersede of ["input", "retire", "navigation"]) {
  Deno.test(`return-source acquisition is retired by ${supersede}`, async () => {
    await viewportFixture(async ({ pane, flush }) => {
      const lease = acquireViewport(pane),
        owner = lease.owner,
        prepare = Promise.withResolvers<void>();
      let applied = false, signal!: AbortSignal;
      const restore = (owner as typeof owner & {
        restore?(
          ready: (signal: AbortSignal) => Promise<void>,
          apply: () => Promise<void>,
        ): Promise<void>;
      }).restore;
      try {
        assert(restore);
        const work = restore((value) => {
          signal = value;
          return prepare.promise;
        }, () => {
          applied = true;
          return Promise.resolve();
        });
        let navigation: Promise<void> | undefined;
        if (supersede === "retire") lease.release();
        else if (supersede === "navigation") {
          navigation = owner.navigate(() => ({
            start: 300,
            end: 400,
            measured: true,
          }), { intent: "user" });
        } else {
          pane.scrollTop = 48;
          pane.dispatchEvent(new Event("scroll"));
        }
        assertEquals(signal.aborted, true);
        prepare.resolve();
        await work;
        flush();
        await navigation;
        assertEquals(applied, false);
      } finally {
        prepare.resolve();
        lease.release();
      }
    }, { tail: false });
  });
}

Deno.test("large native input keeps its displacement when no new measured source is mounted yet", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    let prefix = 800, visible = true;
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () =>
        visible
          ? { key: "source", offset: pane.scrollTop - prefix }
          : undefined,
      resolve: (anchor) => prefix + anchor.offset,
    });
    try {
      lease.owner.keepAnchor();
      for (let i = 0; i < 4; i++) flush();
      const wheel = new Event("wheel");
      Object.defineProperty(wheel, "deltaY", { value: -900 });
      pane.dispatchEvent(wheel);
      visible = false;
      pane.scrollTop = 0;
      pane.dispatchEvent(new Event("scroll"));
      lease.owner.transaction(() => {
        prefix += 100;
        height(1100);
      });
      assertEquals(pane.scrollTop, 100);
    } finally {
      release();
      lease.release();
    }
  });
});

Deno.test("reader input before materialization transfers the anchor after measurement", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane), retained = new Set<string>();
    let visible = true, second = 400;
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () =>
        visible
          ? {
            key: pane.scrollTop < second ? "old" : "visible",
            offset: pane.scrollTop - (pane.scrollTop < second ? 0 : second),
          }
          : undefined,
      resolve: (anchor) =>
        (anchor.key === "visible" ? second : 0) + anchor.offset,
      retain: (anchor) => {
        retained.add(anchor.key);
        return () => retained.delete(anchor.key);
      },
    });
    try {
      for (let n = 0; n < 4; n++) flush();
      visible = false;
      const wheel = new Event("wheel");
      Object.defineProperty(wheel, "deltaY", { value: 500 });
      pane.dispatchEvent(wheel);
      pane.scrollTop = 500;
      pane.dispatchEvent(new Event("scroll"));
      pane.dispatchEvent(new Event("scrollend"));
      assertEquals(
        [...retained],
        ["old"],
        "the old measured attachment bridges unmounted space",
      );
      // Materialization starts after reader input, not before it.
      const measured = lease.owner.hold();
      visible = true;
      measured();
      for (let n = 0; n < 4; n++) flush();
      assertEquals(
        [...retained],
        ["visible"],
        "settlement must transfer even when input preceded the geometry barrier",
      );
      lease.owner.transaction(() => {
        second += 120;
        height(1120);
      });
      assertEquals(
        pane.scrollTop,
        620,
        "feedback growth between old and visible sources compensates at the visible anchor",
      );
    } finally {
      release();
      lease.release();
    }
    assertEquals([...retained], []);
  }, { tail: false });
});

for (const input of ["wheel", "keydown"]) {
  Deno.test(`${input} transfers the retained source after the final measurement lease`, () => {
    viewportFixture(({ pane, height, flush }) => {
      const lease = acquireViewport(pane), retained = new Set<string>();
      let second = 400;
      const release = lease.owner.register({
        id: "rows",
        depth: 1,
        anchor: () =>
          pane.scrollTop < second
            ? { key: "a", offset: pane.scrollTop }
            : { key: "b", offset: pane.scrollTop - second },
        resolve: (anchor) => (anchor.key === "b" ? second : 0) + anchor.offset,
        retain: (anchor) => {
          retained.add(anchor.key);
          return () => retained.delete(anchor.key);
        },
      });
      const move = (top: number) => {
        if (input === "wheel") {
          pane.scrollTop = top;
        } else {
          const steps = (top - pane.scrollTop) / pane.clientHeight;
          for (let i = 0; i < steps; i++) {
            const event = new Event("keydown");
            Object.defineProperty(event, "key", { value: "PageDown" });
            pane.dispatchEvent(event);
          }
        }
        pane.dispatchEvent(new Event("scroll"));
        pane.dispatchEvent(new Event("scrollend"));
      };
      try {
        for (let n = 0; n < 4; n++) flush();
        move(100);
        flush();
        const first = lease.owner.hold(), last = lease.owner.hold();
        move(500);
        for (let n = 0; n < 4; n++) flush();
        assertEquals([...retained], ["a"]);
        first();
        for (let n = 0; n < 4; n++) flush();
        assertEquals(
          [...retained],
          ["a"],
          "another measurement still owns the barrier",
        );
        last();
        for (let n = 0; n < 4; n++) flush();
        assertEquals(
          [...retained],
          ["b"],
          "the visible measured source replaces the old pin without another input",
        );
        lease.owner.transaction(() => {
          second += 120;
          height(1120);
        });
        assertEquals(
          pane.scrollTop,
          620,
          "growth between the old and visible sources preserves the reader's position",
        );
      } finally {
        release();
        lease.release();
      }
      assertEquals([...retained], []);
    }, { tail: false });
  });
}

for (const name of ["Sessions", "Timeline", "Transcript"]) {
  Deno.test(`${name} commits prepend compensation with its geometry revision`, () => {
    viewportFixture(({ pane, height, flush }) => {
      const lease = acquireViewport(pane);
      let prefix = 300, retained = 0;
      const release = lease.owner.register({
        id: "rows",
        depth: 1,
        anchor: () => ({ key: "source", offset: pane.scrollTop - prefix }),
        resolve: (anchor) => prefix + anchor.offset,
        retain: () => {
          retained++;
          return () => {
            retained--;
          };
        },
      });
      try {
        for (let i = 0; i < 4; i++) flush();
        pane.scrollTop = 600;
        pane.dispatchEvent(new Event("scroll"));
        lease.owner.keepAnchor();
        for (let i = 0; i < 4; i++) flush();
        lease.owner.transaction(() => {
          prefix += 1000;
          height(2400);
        });
        assertEquals(
          pane.scrollTop,
          1600,
          "compensation precedes the next frame",
        );
        assertEquals(
          retained,
          1,
          "only the current source attachment is pinned",
        );
      } finally {
        release();
        lease.release();
      }
      assertEquals(retained, 0);
    }, { tail: false });
  });
}

Deno.test("descendant measurement leases prevent a guessed predecessor replacing the measured source", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    let prefix = 300, pending = false;
    const release = lease.owner.register({
      id: "source",
      depth: 3,
      anchor: () =>
        pending
          ? { key: "predecessor", offset: 42 }
          : { key: "visible", offset: pane.scrollTop - prefix },
      resolve: (anchor) =>
        anchor.key === "visible" ? prefix + anchor.offset : anchor.offset,
    });
    try {
      lease.owner.keepAnchor();
      for (let i = 0; i < 4; i++) flush();
      const measured = lease.owner.hold();
      pending = true;
      for (let i = 0; i < 10; i++) flush();
      // Quiet frames cannot certify an outstanding child measurement.
      const wheel = new Event("wheel");
      Object.defineProperty(wheel, "deltaY", { value: -48 });
      pane.dispatchEvent(wheel);
      pane.scrollTop -= 48;
      pane.dispatchEvent(new Event("scroll"));
      lease.owner.transaction(() => {
        prefix += 1000;
        height(2400);
      });
      assertEquals(pane.scrollTop, 1852);
      measured();
      assertEquals(pane.scrollTop, 1852);
    } finally {
      release();
      lease.release();
    }
  });
});

Deno.test("settled geometry does not repeatedly assign an already-applied position", () => {
  viewportFixture(({ writes, flush }) => {
    const before = writes();
    for (let i = 0; i < 5; i++) flush();
    assertEquals(writes(), before);
  });
});

Deno.test("reader intent: an unbound source reacquires its pin when its window returns", () => {
  viewportFixture(({ pane, flush }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    const register = () =>
      owner.register({
        id: "rows",
        depth: 1,
        anchor: () => ({ key: "source", offset: -20 }),
        resolve: (anchor) => 420 + anchor.offset,
        retain: ({ key }) => {
          retained.add(key);
          return () => retained.delete(key);
        },
      });
    const retained = new Set<string>();
    let release = register();
    try {
      owner.keepAnchor();
      flush();
      assertEquals([...retained], ["source"]);
      release();
      flush();
      assertEquals([...retained], []);
      release = register();
      assertEquals([...retained], ["source"]);
      flush();
      assertEquals(pane.scrollTop, 400);
    } finally {
      release();
      lease.release();
    }
  });
});

Deno.test("reader intent: Follow does not publish a provisional tail as position", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    try {
      flush();
      assertEquals(pane.scrollTop, 900);
      const measured = owner.hold();
      owner.transaction(() => height(1200));
      assertEquals(pane.scrollTop, 900);
      height(1100);
      measured();
      flush();
      assertEquals(pane.scrollTop, 1000);
      assertEquals(owner.following(), true);
    } finally {
      lease.release();
    }
  });
});

function bindTailFixture(
  owner: ViewportPosition,
  pane: HTMLElement,
  insertion?: () => TranscriptInsertion | undefined,
) {
  const row = (key: string) => ({
    isConnected: true,
    dataset: { virtualKey: key },
  });
  const original = row("tail");
  let current: ReturnType<typeof row> | undefined = original;
  const start = () => pane.scrollHeight - 40;
  const flow = {
    isConnected: true,
    contains: (element: unknown) => element === original || element === current,
  } as unknown as HTMLElement;
  const unbind = owner.bindTranscript(flow, insertion);
  const register = () => {
    const anchor = () =>
      current && {
        key: current.dataset.virtualKey,
        offset: pane.scrollTop - start(),
      };
    const geometry = {
      id: "transcript",
      depth: 1,
      anchor,
      resolve: ({ offset }: { offset: number }) => start() + offset,
      prompt: anchor,
      trailingRow: () => current as unknown as HTMLElement | undefined,
    };
    return owner.register(geometry);
  };
  let unregister = register();
  return {
    original,
    row,
    paintedY: () => start() - pane.scrollTop,
    setTail: (next?: ReturnType<typeof row>) => current = next,
    replaceGeometry() {
      unregister();
      unregister = register();
    },
    dispose() {
      unregister();
      unbind();
    },
  };
}

Deno.test("SessionOpened measures the retained anchor and descendants before its first position write", async () => {
  await viewportFixture(async ({ pane, flush, writes }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    let start: number | undefined, measured = false;
    const unregister = owner.register({
      id: "transcript",
      depth: 1,
      anchor: () => undefined,
      openingTop: () => 400,
      resolve: ({ offset }) => measured ? start! + offset : undefined,
    });
    let demanded = false;
    const unsubscribe = owner.subscribe((demand) => {
      if (typeof demand !== "object" || !demand || demanded) return;
      assertEquals(demand.source.anchor.key, "saved");
      assertEquals(pane.scrollTop, 0, "demand is not a position write");
      demanded = true;
      const release = owner.hold();
      owner.measure(() => {
        start = 450;
        owner.measure(() => {
          measured = true;
          release();
          return true;
        });
        return true;
      });
    });
    try {
      owner.sessionOpened({
        source: {
          id: "transcript",
          anchor: { key: "saved", offset: 10 },
        },
      });
      await Promise.resolve();
      assertEquals(pane.scrollTop, 460);
      assertEquals(writes(), 1);
      flush();
      assertEquals(writes(), 1);
      assertEquals(owner.following(), false);
    } finally {
      unsubscribe();
      unregister();
      lease.release();
    }
  }, { tail: false });
});

for (const reason of ["missing", "unmeasurable", "remapped away"] as const) {
  Deno.test(`SessionOpened follows newest rows instead of a ${reason} anchor`, async () => {
    await viewportFixture(async ({ pane, height, flush, writes }) => {
      const lease = acquireViewport(pane), { owner } = lease;
      const row = { isConnected: true } as HTMLElement;
      const unbind = owner.bindTranscript({
        isConnected: true,
        contains: (element: HTMLElement) => element === row,
      } as unknown as HTMLElement);
      let acquired = false, measurable = false, mounted = false;
      const unregister = owner.register({
        id: "transcript",
        depth: 1,
        anchor: () => undefined,
        resolve: () => measurable ? 200 : undefined,
        prompt: () => undefined,
        openingTop: (anchor) => {
          if (!acquired) return;
          return !anchor
            ? 1200
            : reason === "missing" && !measurable
            ? undefined
            : 200;
        },
        trailingRow: () => mounted ? row : undefined,
      });
      const unsubscribe = owner.subscribe((demand) => {
        if (typeof demand !== "number" || mounted) return;
        mounted = true;
        return true;
      });
      try {
        owner.sessionOpened({
          source: {
            id: "transcript",
            anchor: { key: "saved", offset: 0 },
          },
        });
        await Promise.resolve();
        assertEquals(
          writes(),
          0,
          "do not restore before any window is acquired",
        );
        acquired = true;
        height(1200);
        if (reason === "remapped away") {
          owner.remap("transcript", () => undefined);
        }
        owner.reconcileAfterDOM();
        await Promise.resolve();
        flush();
        const y = 1150 - pane.scrollTop;
        assertEquals(
          mounted && y >= 0 && y < pane.clientHeight,
          true,
          "newest row intersects the viewport",
        );
        assertEquals(owner.following(), true);
        assertEquals(writes(), 1, "only the measured tail commits a position");
        measurable = true;
        owner.reconcileAfterDOM();
        await Promise.resolve();
        flush();
        assertEquals(
          pane.scrollTop,
          1100,
          "late anchor cannot reclaim the viewport",
        );
      } finally {
        unsubscribe();
        unregister();
        unbind();
        lease.release();
      }
    }, { tail: false });
  });
}

Deno.test("paint samples wait for transcript geometry after a held-page replacement", async () => {
  await viewportFixture(async ({ pane, height, flush }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    const unregister = owner.register({
      id: "transcript",
      depth: 1,
      anchor: () => undefined,
      resolve: () => undefined,
      prompt: () => undefined,
      openingTop: () => 1200,
    });
    try {
      height(1200);
      owner.sessionOpened({});
      await Promise.resolve();
      flush();
      assertEquals(owner.paintMetrics()?.scrollTop, 1100);

      const release = owner.hold();
      try {
        height(2300);
        owner.layout();
        flush();
        assertEquals(owner.paintMetrics(), undefined);
      } finally {
        release();
      }
      flush();
      await Promise.resolve();
      assertEquals(owner.paintMetrics()?.scrollTop, 2200);
    } finally {
      unregister();
      lease.release();
    }
  }, { tail: false });
});

for (
  const reason of [
    "zero-height tail",
    "hidden tail",
    "zero-height anchor",
    "ready empty projection",
  ] as const
) {
  Deno.test(`SessionOpened settles by content end with a ${reason}`, async () => {
    await viewportFixture(async ({ pane, height, flush, writes }) => {
      const lease = acquireViewport(pane), { owner } = lease;
      const hidden = { isConnected: false } as HTMLElement;
      const unbind = owner.bindTranscript({
        isConnected: true,
        contains: () => false,
      } as unknown as HTMLElement);
      let anchorHeight = 160, tailDemanded = false;
      const unregister = owner.register({
        id: "transcript",
        depth: 1,
        anchor: () => undefined,
        prompt: () => undefined,
        openingTop: (anchor) =>
          anchor ? 250 : reason === "ready empty projection" ? 0 : 1200,
        resolve: (_, measured) =>
          !measured || anchorHeight > 0 ? 250 : undefined,
        // Model the old tail contract: a zero-extent or hidden key supplies no
        // connected trailing row, even after every measurement has settled.
        ...{ trailingRow: () => reason === "hidden tail" ? hidden : undefined },
      });
      const unsubscribe = owner.subscribe((demand) => {
        if (demand && typeof demand === "object") {
          if (!anchorHeight) return false;
          owner.measure(() => {
            anchorHeight = 0;
            return true;
          });
          return true;
        }
        if (typeof demand !== "number" || tailDemanded) return false;
        tailDemanded = true;
        return true;
      });
      try {
        height(1200);
        owner.sessionOpened(
          reason === "zero-height anchor"
            ? {
              source: { id: "transcript", anchor: { key: "saved", offset: 0 } },
            }
            : {},
        );
        await Promise.resolve();
        flush();
        assertEquals(tailDemanded, true);
        assertEquals(
          pane.scrollTop,
          1100,
          "the measured content end settles Follow",
        );
        assertEquals(writes(), 1);
        assertEquals(owner.following(), true);
        anchorHeight = 160;
        owner.reconcileAfterDOM();
        await Promise.resolve();
        flush();
        assertEquals(
          pane.scrollTop,
          1100,
          "late validity does not restore an abandoned anchor",
        );
      } finally {
        unsubscribe();
        unregister();
        unbind();
        lease.release();
      }
    }, { tail: false });
  });
}

Deno.test("SessionOpened settles the cold tail and descendants before its first position write", async () => {
  await viewportFixture(async ({ pane, height, flush, writes }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    let acquired = false, mounted = false, demanded = false;
    const row = { isConnected: true } as HTMLElement;
    const unbind = owner.bindTranscript({
      isConnected: true,
      contains: (element: HTMLElement) => element === row,
    } as unknown as HTMLElement);
    const unregister = owner.register({
      id: "cold",
      depth: 1,
      anchor: () => undefined,
      resolve: () => undefined,
      prompt: () => undefined,
      trailingRow: () => mounted ? row : undefined,
      openingTop: () => acquired ? 1200 : undefined,
    });
    const unsubscribe = owner.subscribe((demand) => {
      if (demanded) return;
      assertEquals(demand, 1100);
      assertEquals(writes(), 0, "demand is not a position write");
      demanded = true;
      return true;
    }, () => {
      mounted = true;
      const release = owner.hold();
      owner.measure(() => {
        height(1300);
        owner.measure(() => {
          height(1400);
          release();
          return true;
        });
        return true;
      });
    });
    try {
      owner.sessionOpened({});
      await Promise.resolve();
      assertEquals(demanded, false);
      assertEquals(writes(), 0);
      acquired = true;
      height(1200);
      owner.reconcileAfterDOM();
      await Promise.resolve();
      assertEquals(pane.scrollTop, 1300);
      assertEquals(writes(), 1);
      flush();
      assertEquals(writes(), 1);
      assertEquals(owner.following(), true);
    } finally {
      unsubscribe();
      unregister();
      unbind();
      lease.release();
    }
  }, { tail: false });
});

for (const interrupted of [false, true]) {
  Deno.test(`SessionOpened waits for cold keys without claiming user input: ${interrupted}`, async () => {
    await viewportFixture(async ({ pane, height, flush, writes }) => {
      const lease = acquireViewport(pane), { owner } = lease;
      let acquired = false;
      const row = { isConnected: true } as HTMLElement;
      const unbind = owner.bindTranscript({
        isConnected: true,
        contains: (element: HTMLElement) => element === row,
      } as unknown as HTMLElement);
      const unregister = owner.register({
        id: "cold",
        depth: 1,
        anchor: () => undefined,
        resolve: () => undefined,
        prompt: () => undefined,
        trailingRow: () => acquired ? row : undefined,
        openingTop: () => acquired ? 1200 : undefined,
      });
      try {
        owner.sessionOpened({});
        await Promise.resolve();
        assertEquals(writes(), 0);
        if (interrupted) owner.input(50);
        acquired = true;
        height(1200);
        owner.reconcileAfterDOM();
        await Promise.resolve();
        flush();
        assertEquals(pane.scrollTop, interrupted ? 50 : 1100);
        assertEquals(owner.following(), !interrupted);
      } finally {
        unregister();
        unbind();
        lease.release();
      }
    }, { tail: false });
  });
}

Deno.test("Latest keeps the settled tail through a superseded return's leased prepend", async () => {
  await viewportFixture(async ({ pane, height, flush, writes }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    const delivered = Promise.withResolvers<void>();
    let insertion: TranscriptInsertion | undefined;
    const transcript = bindTailFixture(owner, pane, () => insertion);
    try {
      owner.follow();
      flush();
      let restored = false, signal!: AbortSignal;
      const restore = owner.restore(async (value) => {
        signal = value;
        await delivered.promise;
        owner.transaction(() => {
          // Content in flight can still be admitted; its restore cannot apply.
          insertion = { kind: "older-page", revision: 1, rows: ["older"] };
          height(2200);
        });
      }, () => {
        restored = true;
        return Promise.resolve();
      });
      const latest = owner.latest(() => Promise.resolve());
      await Promise.resolve();
      flush();
      await latest;
      await Promise.resolve();
      assertEquals(signal.aborted, true);
      assertEquals(pane.scrollTop, 900);
      const y = transcript.paintedY(), before = owner.snapshot();
      const written = writes(), release = owner.hold();
      delivered.resolve();
      await restore;
      assertEquals(restored, false);
      assertEquals(owner.following(), true);
      assertEquals(
        pane.scrollTop,
        2100,
        "compensate before releasing the lease",
      );
      assertEquals(transcript.paintedY(), y);
      assertEquals(writes() - written, 1);
      assert(
        owner.snapshot() === before,
        "the snapshot still waits for leases",
      );
      release();
      flush();
      await Promise.resolve();
      assertEquals(owner.snapshot().distanceFromBottom, 0);
      assertEquals(writes() - written, 1);
    } finally {
      transcript.dispose();
      lease.release();
    }
  }, { tail: false });
});

Deno.test("Follow repairs leased native clamp/regrowth before wheel-away claims Read", async () => {
  await viewportFixture(async ({ pane, height, flush, writes }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    const transcript = bindTailFixture(owner, pane);
    try {
      height(39834);
      owner.follow();
      flush();
      await Promise.resolve();
      assertEquals(pane.scrollTop, 39734);
      const before = owner.snapshot(), written = writes();
      const first = owner.hold(), last = owner.hold();
      owner.transaction(() => height(39810));
      assertEquals(pane.scrollTop, 39710);
      assertEquals(writes(), written, "the contraction clamps natively");
      owner.transaction(() => height(39834));
      pane.dispatchEvent(new Event("scroll"));
      assertEquals(pane.scrollTop, 39734, "repair before the wheel arrives");
      assertEquals(writes() - written, 1);
      assertEquals(owner.following(), true);
      assert(owner.snapshot() === before);

      const wheel = new Event("wheel", { cancelable: true });
      Object.defineProperty(wheel, "deltaY", { value: -8 });
      pane.dispatchEvent(wheel);
      flush();
      assertEquals(wheel.defaultPrevented, true);
      assertEquals(owner.following(), false);
      assertEquals(pane.scrollTop, 39726);
      first();
      last();
      flush();
      await Promise.resolve();
      assertEquals(owner.snapshot().distanceFromBottom, 8);
    } finally {
      transcript.dispose();
      lease.release();
    }
  }, { tail: false });
});

Deno.test("root resize compensates the committed Follow tail before the next frame", async () => {
  await viewportFixture(async ({ pane, viewportHeight, resize, flush }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    const transcript = bindTailFixture(owner, pane);
    try {
      owner.follow();
      flush();
      await Promise.resolve();
      assertEquals(pane.scrollTop, 900);
      const before = owner.snapshot(), release = owner.hold();

      viewportHeight(97);
      resize();
      assertEquals(pane.scrollTop, 903);
      await Promise.resolve();
      assert(owner.snapshot() === before, "the lease still gates settlement");

      release();
      flush();
      await Promise.resolve();
      assertEquals(owner.snapshot().viewportHeight, 97);
      assertEquals(owner.snapshot().distanceFromBottom, 0);
    } finally {
      transcript.dispose();
      lease.release();
    }
  }, { tail: false });
});

for (
  const change of [
    "new key",
    "remount",
    "disconnected",
    "unmaterialized",
    "new root",
  ]
) {
  Deno.test(`Follow cannot promote a provisional tail: ${change}`, () => {
    viewportFixture(({ pane, height, flush }) => {
      const lease = acquireViewport(pane), { owner } = lease;
      const transcript = bindTailFixture(owner, pane);
      try {
        const initial = owner.hold();
        owner.follow();
        flush();
        assertEquals(pane.scrollTop, 0, "connected but not yet committed");
        initial();
        flush();
        assertEquals(pane.scrollTop, 900);

        const release = owner.hold();
        owner.transaction(() => {
          // An append can leave the old node connected, and a remount can keep
          // the old key. Neither is proof of continuity of the trailing row.
          if (change === "new key") transcript.setTail(transcript.row("new"));
          if (change === "remount" || change === "disconnected") {
            transcript.original.isConnected = false;
          }
          if (change === "remount") transcript.setTail(transcript.row("tail"));
          if (change === "unmaterialized") transcript.setTail();
          if (change === "new root") transcript.replaceGeometry();
          height(1200);
        });
        assertEquals(pane.scrollTop, 900);
        owner.transaction(() => height(1300));
        assertEquals(
          pane.scrollTop,
          900,
          "the lease cannot certify a new tail",
        );
        release();
        flush();
        assertEquals(pane.scrollTop, 1200);
      } finally {
        transcript.dispose();
        lease.release();
      }
    }, { tail: false });
  });
}

Deno.test("scrollend without a new input or layout does not undo an observed reader position", () => {
  viewportFixture(({ pane, height, resize, flush }) => {
    pane.scrollTop = 892;
    pane.dispatchEvent(new Event("scroll"));
    pane.dispatchEvent(new Event("scrollend"));
    for (let i = 0; i < 4; i++) flush();
    assertEquals(pane.scrollTop, 892);
    height(1100);
    resize();
    for (let i = 0; i < 4; i++) flush();
    assertEquals(pane.scrollTop, 1000);
  });
});

Deno.test("reveal completes when its relative geometry is measured while preceding content grows", async () => {
  let result!: Promise<void>;
  viewportFixture(({ pane, flush }) => {
    const lease = acquireViewport(pane);
    let start = 700;
    try {
      result = lease.owner.navigate(() => {
        start += 20;
        return { start, end: start + 20, measured: true };
      }, { align: "center", intent: "user" });
      void result.catch(() => {});
      for (let i = 0; i < 5; i++) flush();
    } finally {
      lease.release();
    }
  });
  await result;
});

Deno.test("measured follow remains a follow intent through a transient native range clamp", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () => undefined,
      resolve: () => undefined,
    });
    try {
      height(1100);
      lease.owner.layout();
      pane.scrollTop = 800;
      pane.dispatchEvent(new Event("scroll"));
      for (let i = 0; i < 5; i++) flush();
      assertEquals(pane.scrollTop, 1000);
    } finally {
      release();
      lease.release();
    }
  });
});

Deno.test("wheel-away at the top keeps an anchor without waiting for an impossible scrollend", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    let prefix = 0;
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key: "row", offset: pane.scrollTop - prefix }),
      resolve: (anchor) => prefix + anchor.offset,
    });
    try {
      pane.scrollTop = 0;
      pane.dispatchEvent(new Event("scroll"));
      const event = new Event("wheel");
      Object.defineProperty(event, "deltaY", { value: -100 });
      pane.dispatchEvent(event);
      prefix = 100;
      height(1100);
      lease.owner.layout();
      for (let i = 0; i < 5; i++) flush();
      assertEquals(pane.scrollTop, 100);
    } finally {
      release();
      lease.release();
    }
  });
});

for (const movedBeforeLayout of [true, false]) {
  Deno.test(`active wheel preserves identity and input displacement across prepend (input first: ${movedBeforeLayout})`, () => {
    viewportFixture(({ pane, height, flush }) => {
      const lease = acquireViewport(pane);
      let prefix = 300;
      const release = lease.owner.register({
        id: "rows",
        depth: 1,
        anchor: () => ({ key: "row", offset: pane.scrollTop - prefix }),
        resolve: (anchor) => prefix + anchor.offset,
      });
      try {
        pane.scrollTop = 600;
        pane.dispatchEvent(new Event("scroll"));
        lease.owner.keepAnchor();
        for (let i = 0; i < 4; i++) flush();
        const wheel = new Event("wheel");
        Object.defineProperty(wheel, "deltaY", { value: -20 });
        pane.dispatchEvent(wheel);
        if (movedBeforeLayout) {
          pane.scrollTop = 580;
          pane.dispatchEvent(new Event("scroll"));
        }
        prefix += 1000;
        height(2400);
        lease.owner.layout();
        if (!movedBeforeLayout) pane.scrollTop = 580;
        // The native event can be delivered after the model/DOM prefix changes.
        pane.dispatchEvent(new Event("scroll"));
        for (let i = 0; i < 4; i++) flush();
        assertEquals(pane.scrollTop, 1580);
        pane.dispatchEvent(new Event("scrollend"));
        for (let i = 0; i < 4; i++) flush();
        assertEquals(pane.scrollTop, 1580);
      } finally {
        release();
        lease.release();
      }
    });
  });
}

Deno.test("a paged list's end is a reader position, not a tail to follow", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key: "row", offset: pane.scrollTop }),
      resolve: (anchor) => anchor.offset,
    });
    try {
      for (let i = 0; i < 4; i++) flush();
      pane.scrollTop = 900;
      pane.dispatchEvent(new Event("scroll"));
      const wheel = new Event("wheel");
      Object.defineProperty(wheel, "deltaY", { value: 100 });
      pane.dispatchEvent(wheel);
      // The demanded older page arrives below the row the reader is on.
      height(1100);
      lease.owner.layout();
      for (let i = 0; i < 5; i++) flush();
      assertEquals(pane.scrollTop, 900);
    } finally {
      release();
      lease.release();
    }
  }, { tail: false });
});

Deno.test("native scrolling moves a standalone window past its retained anchor while measurements are pending", async () => {
  await viewportFixture(async ({ pane, flush, writes }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    const unregister = owner.register({
      id: "options",
      depth: 1,
      anchor: () => {
        const start = pane.scrollTop < 400 ? 0 : 400;
        return {
          key: start ? "later" : "first",
          offset: pane.scrollTop - start,
        };
      },
      resolve: ({ key, offset }) => (key === "later" ? 400 : 0) + offset,
    });
    const demanded: number[] = [];
    const unsubscribe = owner.subscribe(() => {
      demanded.push(pane.scrollTop);
    });
    try {
      owner.keepAnchor();
      flush();
      await Promise.resolve();
      const release = owner.hold();
      const wheel = new Event("wheel", { cancelable: true });
      Object.defineProperty(wheel, "deltaY", { value: 400 });
      pane.dispatchEvent(wheel);
      assertEquals(wheel.defaultPrevented, false);
      pane.scrollTop = 400;
      const nativeWrites = writes();
      pane.dispatchEvent(new Event("scroll"));
      await Promise.resolve();
      assert(
        demanded.includes(400),
        "native movement must demand its visible range",
      );
      release();
      flush();
      await Promise.resolve();
      assertEquals(owner.snapshot().scrollTop, 400);
      assertEquals(
        writes(),
        nativeWrites,
        "do not replay the native displacement",
      );
    } finally {
      unsubscribe();
      unregister();
      lease.release();
    }
  }, { tail: false });
});

Deno.test("a transcript without a vertical scroll range leaves wheel input unclaimed", () => {
  viewportFixture(({ pane, height, flush }) => {
    height(pane.clientHeight);
    const wheel = new Event("wheel", { cancelable: true });
    Object.defineProperty(wheel, "deltaY", { value: 480 });
    pane.dispatchEvent(wheel);
    flush();
    assertEquals(wheel.defaultPrevented, false);
    assertEquals(pane.scrollTop, 0);
  });
});

Deno.test("2.453b: shouldCompensateTail gates early Follow tail compensation under active leases", () => {
  const base = {
    leases: 1,
    sameTail: true,
    sameRevision: true,
    hasSource: false,
    hasTrack: false,
    hasInsertion: false,
  };
  assertEquals(shouldCompensateTail(base), true);
  assertEquals(shouldCompensateTail({ ...base, leases: 0 }), false);
  assertEquals(shouldCompensateTail({ ...base, sameTail: false }), false);
  assertEquals(shouldCompensateTail({ ...base, sameRevision: false }), false);
  assertEquals(shouldCompensateTail({ ...base, hasSource: true }), false);
  assertEquals(shouldCompensateTail({ ...base, hasTrack: true }), false);
  assertEquals(shouldCompensateTail({ ...base, hasInsertion: true }), false);
});

Deno.test("2.453b: Follow keeps scrollTop at maximum on first commit when committed trailing row grows under a measurement lease", async () => {
  await viewportFixture(async ({ pane, height, flush, writes }) => {
    const lease = acquireViewport(pane), { owner } = lease;
    const transcript = bindTailFixture(owner, pane);
    try {
      owner.follow();
      flush();
      await Promise.resolve();
      assertEquals(pane.scrollTop, 900);
      const written = writes();

      // Simulate ResizeObserver holding a lease while the committed trailing
      // row grows during streaming; trailingRow still returns the same node.
      const release = owner.hold();
      owner.transaction(() => height(1048));
      assertEquals(
        pane.scrollTop,
        948,
        "Follow must track trailing-row growth on frame 1 without a 1-frame stutter",
      );
      assertEquals(writes() - written, 1);
      release();
      flush();
      await Promise.resolve();
      assertEquals(pane.scrollTop, 948);
      assertEquals(owner.snapshot().distanceFromBottom, 0);
    } finally {
      transcript.dispose();
      lease.release();
    }
  }, { tail: false });
});

/** Controlled native event/frame order; assertions observe viewport position. */
function viewportFixture(
  run: (f: {
    pane: HTMLElement;
    height(value: number): void;
    viewportHeight(value: number): void;
    resize(): void;
    mutate(): void;
    flush(): void;
    writes(): number;
    heightReads(): number;
  }) => void | Promise<void>,
  { tail = true } = {},
) {
  const names = [
    "document",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "ResizeObserver",
    "MutationObserver",
    "Element",
    "getComputedStyle",
  ] as const;
  const saved = names.map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name)
  );
  let next = 0, resize = () => {}, mutate = () => {};
  const frames = new Map<number, FrameRequestCallback>();
  class FixtureElement extends EventTarget {
    closest() {
      return null;
    }
  }
  class Pane extends FixtureElement {
    writes = 0;
    naturalHeight = 1000;
    heightReads = 0;
    visibleHeight = 100;
    get clientHeight() {
      this.heightReads++;
      return this.visibleHeight;
    }
    track: FixtureTrack | undefined;
    #top = 0;
    get scrollHeight() {
      return Math.max(
        this.visibleHeight,
        this.naturalHeight +
          (parseFloat(this.track?.style.blockSize ?? "") || 0),
      );
    }
    append(track: FixtureTrack) {
      this.track = track;
      track.remove = () => this.track = undefined;
    }
    getBoundingClientRect() {
      return { left: 0 };
    }
    get scrollTop() {
      // Native clamping changes the stored offset; it cannot resurrect when a
      // later layout grows the scroll range again.
      this.#top = Math.min(this.#top, this.scrollHeight - this.visibleHeight);
      return this.#top;
    }
    set scrollTop(value: number) {
      this.writes++;
      this.#top = Math.max(
        0,
        Math.min(value, this.scrollHeight - this.visibleHeight),
      );
    }
  }
  class FixtureTrack {
    style = { blockSize: "" };
    setAttribute() {}
    remove() {}
  }
  const pane = new Pane() as unknown as HTMLElement;
  const values = [
    Object.assign(new EventTarget(), {
      createElement: () => new FixtureTrack(),
    }),
    (callback: FrameRequestCallback) => {
      const id = ++next;
      frames.set(id, callback);
      return id;
    },
    (id: number) => {
      frames.delete(id);
    },
    class {
      constructor(
        callback: (entries: Pick<ResizeObserverEntry, "target">[]) => void,
      ) {
        // A real observer always passes its resized targets.
        resize = () => callback([{ target: pane }]);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    class {
      constructor(callback: () => void) {
        mutate = callback;
      }
      observe() {}
      disconnect() {}
    },
    FixtureElement,
    () => ({ lineHeight: "8px" }),
  ];
  names.forEach((name, i) =>
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: values[i],
    })
  );
  const owner = tail ? followViewport(pane, pane, () => {}) : undefined;
  const flush = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  };
  const cleanup = () => {
    owner?.dispose();
    names.forEach((name, i) => {
      if (saved[i]) Object.defineProperty(globalThis, name, saved[i]!);
      else Reflect.deleteProperty(globalThis, name);
    });
  };
  try {
    flush();
    assertEquals(pane.scrollTop, tail ? 900 : 0);
    const result = run({
      pane,
      height: (value) => {
        (pane as unknown as Pane).naturalHeight = value;
      },
      viewportHeight: (value) => {
        (pane as unknown as Pane).visibleHeight = value;
      },
      resize: () => resize(),
      mutate: () => mutate(),
      flush,
      writes: () => (pane as unknown as Pane).writes,
      heightReads: () => (pane as unknown as Pane).heightReads,
    });
    if (result) return result.finally(cleanup);
  } catch (error) {
    cleanup();
    throw error;
  }
  cleanup();
}

Deno.test("viewport yields a touch sequence claimed by a capture listener", () => {
  viewportFixture(({ pane, flush }) => {
    const touch = (type: string, clientY: number, claimed = false) => {
      const event = new Event(type, { cancelable: true });
      Object.defineProperty(event, "touches", {
        value: [{ identifier: 1, clientX: 0, clientY }],
      });
      if (claimed) event.preventDefault();
      pane.dispatchEvent(event);
      flush();
      return event;
    };
    touch("touchstart", 0);
    touch("touchmove", 43, true);
    touch("touchmove", 50);
    assertEquals(pane.scrollTop, 900);
    touch("touchend", 50);
    touch("touchstart", 0);
    assertEquals(touch("touchmove", 43).defaultPrevented, true);
    assertEquals(pane.scrollTop, 857);
  });
});

Deno.test("viewport position publications coalesce and retirement suppresses pending delivery", async () => {
  await viewportFixture(async ({ pane, flush }) => {
    const lease = acquireViewport(pane);
    try {
      for (let i = 0; i < 4; i++) flush();
      await Promise.resolve();
      let publications = 0;
      lease.owner.subscribe(() => publications++);
      for (let i = 0; i < 3; i++) lease.owner.transaction(() => {});
      assertEquals(
        publications,
        0,
        "transactions do not synchronously reenter subscribers",
      );
      await Promise.resolve();
      assertEquals(publications, 1, "same-turn transactions publish once");
      for (let i = 0; i < 2; i++) lease.owner.transaction(() => {});
      lease.release();
      await Promise.resolve();
      assertEquals(
        publications,
        1,
        "retirement cancels the pending publication",
      );
    } finally {
      lease.release();
    }
  }, { tail: false });
});

Deno.test("viewport reuses a settled native sample for demand and snapshot", async () => {
  await viewportFixture(async ({ pane, flush, heightReads }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    try {
      owner.follow();
      // Place the native top before taking the count; no scroll write is
      // needed, so any extra read is a second sample of unchanged geometry.
      pane.scrollTop = 900;
      await Promise.resolve();
      const reads = heightReads();
      let demand: unknown;
      const unsubscribe = owner.subscribe((top) => {
        demand = top;
      });
      flush();
      await Promise.resolve();
      unsubscribe();
      assertEquals(demand, 900);
      assertEquals(owner.snapshot().scrollTop, 900);
      assertEquals(heightReads() - reads, 1, "Only the complete commit sample");
    } finally {
      lease.release();
    }
  }, { tail: false });
});

Deno.test("repeated passive content changes share one viewport frame", async () => {
  await viewportFixture(
    async ({ pane, height, mutate, flush, heightReads }) => {
      const lease = acquireViewport(pane), owner = lease.owner;
      const release = owner.observe(pane);
      try {
        flush();
        await Promise.resolve();
        const reads = heightReads();
        height(1100);
        mutate();
        height(1200);
        mutate();
        assertEquals(heightReads() - reads, 0);
        flush();
        await Promise.resolve();
        assertEquals(owner.snapshot().contentHeight, 1200);
        assertEquals(heightReads() - reads, 1);
      } finally {
        release();
        lease.release();
      }
    },
    { tail: false },
  );
});

Deno.test("sibling window measurements publish one viewport revision", async () => {
  await viewportFixture(async ({ pane, flush }) => {
    const lease = acquireViewport(pane);
    try {
      flush();
      await Promise.resolve();
      const measured: string[] = [];
      const published: string[][] = [];
      const settle = () => measured.push("settled");
      lease.owner.subscribe(() => published.push([...measured]));
      lease.owner.measure(() => measured.push("first"), settle);
      const cancel = lease.owner.measure(() => measured.push("cancelled"));
      lease.owner.measure(() => measured.push("second"), settle);
      cancel();
      assertEquals(measured, []);
      flush();
      await Promise.resolve();
      assertEquals(published, [["first", "second", "settled"]]);
      lease.owner.measure(() => measured.push("retired"));
      lease.release();
      flush();
      assertEquals(measured, ["first", "second", "settled"]);
    } finally {
      lease.release();
    }
  }, { tail: false });
});

Deno.test("explicit transcript position supersedes queued follow before or after its scroll notification", async () => {
  for (const notify of [false, true]) {
    await viewportFixture(async ({ pane, height, resize, flush }) => {
      const lease = acquireViewport(pane);
      // A genuine final layout change queues follow, then reveal moves the reader.
      height(1100);
      resize();
      const reveal = lease.owner.navigate(() => ({
        start: 200,
        end: 220,
        measured: true,
      }), { align: "start" });
      if (notify) pane.dispatchEvent(new Event("scroll"));
      flush();
      await reveal;
      assertEquals(pane.scrollTop, 200, `late scroll notification: ${!notify}`);
      // Programmatic movement preserves follow intent for subsequent new layout.
      height(1200);
      resize();
      flush();
      assertEquals(pane.scrollTop, 1100);
      lease.release();
    });
  }
});

Deno.test("native geometry clamping is not a newer explicit transcript position", () => {
  viewportFixture(({ pane, height, resize, flush }) => {
    height(950);
    pane.dispatchEvent(new Event("scroll"));
    resize();
    flush();
    assertEquals(pane.scrollTop, 850);
    height(1100);
    resize();
    flush();
    assertEquals(pane.scrollTop, 1000);
  });
});

Deno.test("reader intent: clamp notification after regrowth cannot replace the painted anchor", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    let key = "reader";
    const unregister = owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key, offset: pane.scrollTop }),
      resolve: (anchor) => anchor.offset,
    });
    try {
      owner.input(600);
      flush();
      height(500);
      assertEquals(pane.scrollTop, 400);
      key = "clamp-neighbor";
      height(1000);
      pane.dispatchEvent(new Event("scroll"));
      owner.layout();
      flush();
      assertEquals(pane.scrollTop, 600);
    } finally {
      unregister();
      lease.release();
    }
  });
});

Deno.test("viewport publishes live insertion keys only when transaction demand changes", () => {
  viewportFixture(({ pane, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    let insertion: TranscriptInsertion | undefined;
    const updates: (readonly string[])[] = [];
    const unbind = owner.bindTranscript(
      { isConnected: true } as HTMLElement,
      () => insertion,
    );
    const unregister = owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key: "prompt", offset: 0 }),
      resolve: () => 400,
      prompt: () => ({ key: "prompt", offset: 0 }),
      insertionPins: (keys) => updates.push(keys),
    });
    try {
      owner.keepAnchor();
      flush();
      owner.transaction(() => {
        insertion = {
          kind: "live-commit",
          revision: 1,
          prompt: "prompt",
          rows: ["live"],
        };
      });
      owner.transaction(() => {
        insertion = {
          kind: "live-commit",
          revision: 2,
          prompt: "prompt",
          rows: ["live"],
        };
      });
      flush();
      assertEquals(updates, [["live"]]);
      owner.input(200);
      flush();
      assertEquals(updates, [["live"], []]);
    } finally {
      unregister();
      unbind();
      lease.release();
    }
  });
});

Deno.test("reader intent: only the measured live part of a mixed prepend earns range, until input", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    let physicalEnd = 80, promptStart = 20;
    const flow = {
      isConnected: true,
      getBoundingClientRect: () => ({ bottom: physicalEnd - pane.scrollTop }),
    } as HTMLElement;
    Object.defineProperty(pane, "getBoundingClientRect", {
      value: () => ({ top: 0 }),
    });
    let insertion: TranscriptInsertion | undefined;
    const unbind = owner.bindTranscript(flow, () => insertion);
    const unregister = owner.register({
      id: "transcript",
      depth: 1,
      anchor: () => ({ key: "prompt", offset: pane.scrollTop - promptStart }),
      resolve: (anchor) => promptStart + anchor.offset,
      prompt: () => ({ key: "prompt", offset: pane.scrollTop - promptStart }),
      extent: (key) => key === "live" ? 30 : undefined,
    });
    const extent = (value: number) => {
      physicalEnd = value;
      height(value);
    };
    try {
      extent(80);
      owner.follow();
      flush();
      owner.keepAnchor();
      flush();
      owner.transaction(() => {
        // 30 live + 25 page above the prompt, with concurrent tail shrink.
        insertion = {
          kind: "live-commit",
          revision: 1,
          prompt: "prompt",
          rows: ["live"],
        };
        promptStart += 55;
        extent(95);
      });
      assertEquals(pane.scrollHeight - pane.clientHeight, 30);
      assertEquals(pane.scrollTop, 30);
      owner.transaction(() => extent(130));
      assertEquals(pane.scrollHeight - pane.clientHeight, 55);
      assertEquals(pane.scrollTop, 55);
      owner.input({ delta: -5 });
      flush();
      assertEquals(pane.scrollHeight - pane.clientHeight, 30);
      assertEquals(owner.following(), false);
    } finally {
      unregister();
      unbind();
      lease.release();
    }
  }, { tail: false });
});

Deno.test("a pending reveal survives native clamping of the previous position", async () => {
  let result!: Promise<void>;
  viewportFixture(({ pane, flush }) => {
    const lease = acquireViewport(pane);
    try {
      result = lease.owner.navigate(
        () => ({ start: 200, end: 220, measured: true }),
        { align: "start", intent: "user" },
      );
      void result.catch(() => {});
      // Layout can shrink and grow the native range before its scroll event is
      // delivered. This is geometry, not a newer user navigation intent.
      pane.scrollTop = 800;
      pane.dispatchEvent(new Event("scroll"));
      flush();
      flush();
      flush();
      flush();
      assertEquals(pane.scrollTop, 200);
    } finally {
      lease.release();
    }
  });
  await result;
});

Deno.test("a queued native scroll cannot replace the anchor during a geometry transaction", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    let prefix = 300;
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key: "row", offset: pane.scrollTop - prefix }),
      resolve: (anchor) => prefix + anchor.offset,
    });
    try {
      lease.owner.keepAnchor();
      prefix = 400;
      height(1100);
      lease.owner.layout();
      pane.scrollTop = 850;
      pane.dispatchEvent(new Event("scroll"));
      flush();
      flush();
      flush();
      flush();
      assertEquals(pane.scrollTop, 1000);
    } finally {
      release();
      lease.release();
    }
  });
});

Deno.test("measurement settlement keeps the requested row instead of rebasing to an estimated predecessor", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    let first = true, rowStart = 957;
    const priorStart = 1837;
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () =>
        first ? { key: "row", offset: -57 } : { key: "prior", offset: 63 },
      resolve: (anchor) =>
        (anchor.key === "row" ? rowStart : priorStart) + anchor.offset,
    });
    try {
      lease.owner.keepAnchor();
      first = false;
      rowStart = 1957;
      height(2200);
      lease.owner.layout();
      for (let i = 0; i < 5; i++) flush();
      assertEquals(pane.scrollTop, 1900);
      pane.dispatchEvent(new Event("scrollend"));
      for (let i = 0; i < 5; i++) flush();
      rowStart += 8;
      lease.owner.layout();
      for (let i = 0; i < 5; i++) flush();
      assertEquals(pane.scrollTop, 1908);
    } finally {
      release();
      lease.release();
    }
  });
});

for (const input of ["wheel", "keydown"]) {
  for (const endBeforeMovement of [false, true]) {
    Deno.test(`queued scrollend preserves ${input} through pending geometry (end before movement: ${endBeforeMovement})`, () => {
      viewportFixture(({ pane, flush }) => {
        const lease = acquireViewport(pane);
        const release = lease.owner.register({
          id: "rows",
          depth: 1,
          anchor: () => ({ key: "row", offset: pane.scrollTop }),
          resolve: (anchor) => anchor.offset,
        });
        try {
          for (let n = 0; n < 4; n++) flush();
          const event = new Event(input);
          Object.defineProperty(event, input === "wheel" ? "deltaY" : "key", {
            value: input === "wheel" ? -8 : "ArrowUp",
          });
          pane.dispatchEvent(event);
          lease.owner.layout();
          const wanted = input === "wheel" ? 892 : 884;
          if (!endBeforeMovement) pane.scrollTop = wanted;
          pane.dispatchEvent(new Event("scrollend"));
          if (endBeforeMovement) pane.scrollTop = wanted;
          pane.dispatchEvent(new Event("scroll"));
          pane.dispatchEvent(new Event("scrollend"));
          for (let n = 0; n < 4; n++) flush();
          assertEquals(pane.scrollTop, wanted);
        } finally {
          release();
          lease.release();
        }
      });
    });
  }
}

Deno.test("new input continues past a scroll ending caused by compensation", () => {
  viewportFixture(({ pane, height, flush }) => {
    const lease = acquireViewport(pane);
    let prefix = 300;
    const release = lease.owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key: "row", offset: pane.scrollTop - prefix }),
      resolve: (anchor) => prefix + anchor.offset,
    });
    try {
      lease.owner.keepAnchor();
      for (let n = 0; n < 4; n++) flush();
      const event = new Event("keydown");
      Object.defineProperty(event, "key", { value: "PageUp" });
      pane.dispatchEvent(event);
      pane.scrollTop = 800;
      pane.dispatchEvent(new Event("scroll"));
      // Measured content above the source compensates mid-animation.
      prefix += 100;
      height(1100);
      lease.owner.layout();
      for (let n = 0; n < 4; n++) flush();
      assertEquals(pane.scrollTop, 900);
      pane.dispatchEvent(new Event("scrollend"));
      // Input displaces the reader again while geometry is pending. The old
      // scrollend is just a notification, not the lifetime of the new input.
      lease.owner.layout();
      const wheel = new Event("wheel");
      Object.defineProperty(wheel, "deltaY", { value: -300 });
      pane.dispatchEvent(wheel);
      pane.dispatchEvent(new Event("scroll"));
      for (let n = 0; n < 4; n++) flush();
      assertEquals(pane.scrollTop, 600);
      pane.dispatchEvent(new Event("scrollend"));
      prefix += 100;
      height(1200);
      lease.owner.layout();
      for (let n = 0; n < 4; n++) flush();
      assertEquals(pane.scrollTop, 700);
    } finally {
      release();
      lease.release();
    }
  });
});

Deno.test("one geometry snapshot publishes committed bottom, intent and acquired ends", async () => {
  let published = 0;
  await viewportFixture(async ({ pane, height, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    owner.history({ first: "first", last: "last", exhausted: false });
    owner.subscribeSnapshot(() => published++);
    const before = owner.snapshot();
    const measured = owner.hold();
    owner.transaction(() => height(1400));
    assertEquals(owner.snapshot(), before, "pending geometry is not published");
    measured();
    flush();
    // Delivery is joined to the existing microtask window publication.
    await Promise.resolve();
    const snapshot = owner.snapshot();
    assertEquals(snapshot.distanceFromBottom, 0);
    assertEquals(snapshot.viewportHeight, 100);
    assertEquals(snapshot.contentHeight, 1400);
    assertEquals(snapshot.scrollTop, 1300);
    assertEquals(snapshot.following, true);
    assertEquals(snapshot.history, {
      first: "first",
      last: "last",
      exhausted: false,
    });
    assertEquals(snapshot.revision > before.revision, true);
    lease.release();
  });
  assertEquals(published, 1);
});

Deno.test("jump waits for tail authority and descendant measurements, coalesces and follows growth", async () => {
  await viewportFixture(async ({ pane, height, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    owner.keepAnchor();
    pane.scrollTop = 500;
    pane.dispatchEvent(new Event("scroll"));
    flush();
    let calls = 0;
    const ready = Promise.withResolvers<void>();
    const acquire = () => {
      calls++;
      return ready.promise;
    };
    const first = owner.latest(acquire);
    assertEquals(owner.latest(acquire), first);
    assertEquals(calls, 1);
    assertEquals(owner.following(), false);
    assertEquals(pane.scrollTop, 500);
    const measured = owner.hold();
    ready.resolve();
    await Promise.resolve();
    flush();
    let settled = false;
    void first.then(() => settled = true);
    await Promise.resolve();
    assertEquals(settled, false);
    height(1800);
    measured();
    flush();
    await first;
    assertEquals(pane.scrollTop, 1700);
    assertEquals(owner.following(), true);
    height(2000);
    owner.layout();
    flush();
    assertEquals(pane.scrollTop, 1900);
    lease.release();
  });
});

Deno.test("upward input cancels pending latest without late readiness stealing the reader", async () => {
  await viewportFixture(async ({ pane, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    owner.keepAnchor();
    flush();
    const ready = Promise.withResolvers<void>();
    let signal!: AbortSignal;
    const jump = owner.latest((value) => {
      signal = value;
      return ready.promise;
    });
    const rejected = assertRejects(() => jump, DOMException, "superseded");
    const event = new Event("wheel");
    Object.defineProperty(event, "deltaY", { value: -48 });
    pane.dispatchEvent(event);
    pane.dispatchEvent(new Event("scroll"));
    assertEquals(signal.aborted, true);
    ready.resolve();
    await rejected;
    flush();
    assertEquals(pane.scrollTop, 852);
    assertEquals(owner.following(), false);
    lease.release();
  });
});

Deno.test("snapshot native input and resize share one immutable publication per checkpoint", async () => {
  await viewportFixture(async ({ pane, resize, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    let publications = 0;
    const release = owner.subscribeSnapshot(() => publications++);
    await Promise.resolve();
    const before = owner.snapshot(), count = publications;
    const wheel = new Event("wheel");
    Object.defineProperty(wheel, "deltaY", { value: -200 });
    pane.dispatchEvent(wheel);
    pane.scrollTop = 700;
    pane.dispatchEvent(new Event("scroll"));
    resize();
    flush();
    owner.history({ first: "new-first", last: "new-tail", exhausted: true });
    flush();
    await Promise.resolve();
    const snapshot = owner.snapshot();
    assertEquals(snapshot.distanceFromBottom, 200);
    assertEquals(snapshot.viewportHeight, 100);
    assertEquals(snapshot.following, false);
    assertEquals(snapshot.history, {
      first: "new-first",
      last: "new-tail",
      exhausted: true,
    });
    assertEquals(snapshot.revision > before.revision, true);
    assertEquals(Object.isFrozen(snapshot), true);
    assertEquals(Object.isFrozen(snapshot.history), true);
    assertEquals(publications - count, 1);
    release();
    lease.release();
  });
});

Deno.test("settled reader displacement transfers its pin to the newly visible measured source", () => {
  viewportFixture(({ pane, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    pane.scrollTop = 400;
    pane.dispatchEvent(new Event("scroll"));
    const pins = new Set<string>();
    const release = owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({
        key: pane.scrollTop < 500 ? "old" : "new",
        offset: pane.scrollTop,
      }),
      resolve: (anchor) => anchor.offset,
      retain: (anchor) => {
        pins.add(anchor.key);
        return () => {
          pins.delete(anchor.key);
        };
      },
    });
    try {
      owner.keepAnchor();
      flush();
      assertEquals([...pins], ["old"]);
      const measured = owner.hold();
      const wheel = new Event("wheel");
      Object.defineProperty(wheel, "deltaY", { value: 200 });
      pane.dispatchEvent(wheel);
      pane.scrollTop = 600;
      pane.dispatchEvent(new Event("scroll"));
      assertEquals(
        [...pins],
        ["old"],
        "pending geometry keeps the measured attachment",
      );
      measured();
      flush();
      assertEquals(
        pane.scrollTop,
        600,
        "transfer never changes reader displacement",
      );
      assertEquals(
        [...pins],
        ["new"],
        "settled geometry releases the offscreen source pin",
      );
    } finally {
      release();
      lease.release();
    }
  }, { tail: false });
});

Deno.test("native re-entry into follow releases anchored-source pins even during measurement", () => {
  viewportFixture(({ pane, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    let retained = 0;
    const release = owner.register({
      id: "rows",
      depth: 1,
      anchor: () => ({ key: "source", offset: pane.scrollTop }),
      resolve: (anchor) => anchor.offset,
      retain: () => {
        retained++;
        return () => {
          retained--;
        };
      },
    });
    try {
      owner.keepAnchor();
      pane.scrollTop = 800;
      pane.dispatchEvent(new Event("scroll"));
      flush();
      assertEquals(retained, 1);
      const measured = owner.hold();
      const wheel = new Event("wheel");
      Object.defineProperty(wheel, "deltaY", { value: 100 });
      pane.dispatchEvent(wheel);
      pane.scrollTop = 900;
      pane.dispatchEvent(new Event("scroll"));
      assertEquals(owner.following(), true);
      assertEquals(
        retained,
        0,
        "follow intent cannot retain an anchored source",
      );
      measured();
      flush();
    } finally {
      release();
      lease.release();
    }
  });
});

Deno.test("latest settlement joins descendant materialization from window publication", async () => {
  await viewportFixture(async ({ pane, height, flush }) => {
    const lease = acquireViewport(pane), owner = lease.owner;
    owner.keepAnchor();
    flush();
    await Promise.resolve();
    let once = false, measured: (() => void) | undefined, settled = false;
    const unsubscribe = owner.subscribe(() => {
      if (owner.following() && !once) {
        once = true;
        measured = owner.hold();
      }
    });
    const work = owner.latest(() => Promise.resolve()).then(() =>
      settled = true
    );
    await Promise.resolve();
    flush();
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(once, true);
    assertEquals(
      settled,
      false,
      "publication's new descendants still own measurement",
    );
    height(1800);
    measured!();
    flush();
    await work;
    assertEquals(pane.scrollTop, 1700);
    unsubscribe();
    lease.release();
  });
});
