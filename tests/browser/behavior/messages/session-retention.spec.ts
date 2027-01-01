// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import type { EntityState } from "@otk/protocol";

test.use({ profile: "messages-temperature" });

test("messages.warm-trim-keeps-an-in-flight-older-page", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000);
  const a = await state.native<{ id: string }>("/session", "POST", {
    title: "Paging source",
    messages: Array.from({ length: 105 }, (_, i) => ({
      parts: [{ type: "text", text: `Paging message ${i}` }],
    })),
  });
  const b = await state.native<{ id: string }>("/session", "POST", {
    title: "Paging destination",
  });
  for (
    const [name, session] of [["Paging source", a], [
      "Paging destination",
      b,
    ]] as const
  ) {
    await state.product("tasks.create", {
      directory: state.directory,
      name,
      sessions: [session.id],
    });
    // D103: tab switches select Open members, not just assigned sessions.
    await state.product("sessions.opened", {
      sessionID: session.id,
      opened: true,
    });
  }
  const socket = await wire(page);
  await openSession(state, page, a.id);
  const job = await state.queue(["Held paging reply"], "held");
  try {
    await state.native(`/session/${a.id}/prompt_async`, "POST", {
      agent: "build",
      model: { providerID: "fake", modelID: "scripted" },
      parts: [{ type: "text", text: "Keep this transcript warm" }],
    });
    await expect(page.getByText("Held paging reply", { exact: true }))
      .toBeVisible();
    const flow = page.locator(".otk-message-flow");
    const count = () => flow.getAttribute("data-message-count").then(Number);
    // Request earlier pages from Timeline without moving the transcript's
    // anchor away from the tail. Warm trim would normally retire that prefix.
    await page.locator("[data-panel-view=timeline]").click();
    const earlierPrompts = page.getByRole("button", {
      name: "Load earlier prompts",
      exact: true,
    });
    while (await count() < 75) {
      const initial = await count();
      await earlierPrompts.click();
      await expect.poll(count).toBeGreaterThan(initial);
    }
    const at = socket.sent.length;
    const earlier = () =>
      socket.sent.slice(at).find(({ frame }) =>
        frame.method === "session.messages" &&
        frame.params?.sessionID === a.id && !!frame.params.before
      )?.frame.ref?.key;
    socket.hold((frame) => {
      const key = earlier();
      if (!key) return false;
      return (frame.t === "load.chunk" &&
        (frame.request as { key: string }).key === key) ||
        (frame.t === "request.result" && frame.ref?.key === key);
    });
    const before = await count();
    await earlierPrompts.click();
    await expect.poll(() =>
      socket.held.some(({ frame }) => frame.t === "request.result")
    ).toBe(true);
    const switchTo = async (name: string, id: string) => {
      await page.getByRole("tab", { name, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${id}$`));
    };
    await switchTo("Paging destination", b.id);
    await switchTo("Paging source", a.id);
    socket.release();
    await expect.poll(count).toBeGreaterThan(before);
    await expect(
      page.getByText("Loading earlier messages failed", { exact: true }),
    ).toHaveCount(0);
  } finally {
    socket.release();
    await state.release(job.gate);
  }
});

test("messages.retained-session-first-frame", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(120_000);
  const seed = (tag: string) =>
    state.native<{ id: string }>("/session", "POST", {
      title: `Retention ${tag}`,
      messages: Array.from({ length: 72 }, (_, i) => ({
        parts: [{
          type: "text",
          text: `${tag} seed ${i}\n\n${
            Array.from(
              { length: 1 + (i * 7) % 11 },
              (_, n) => `${tag} detail ${n}`,
            ).join("\n\n")
          }`,
        }],
      })),
    });
  const a = await seed("Alpha"),
    b = await seed("Beta"),
    c = await seed("Gamma");
  for (
    const [name, session] of [["Alpha", a], ["Beta", b], ["Gamma", c]] as const
  ) {
    await state.product("tasks.create", {
      directory: state.directory,
      name,
      sessions: [session.id],
    });
    // D103: tab switches select Open members, not just assigned sessions.
    await state.product("sessions.opened", {
      sessionID: session.id,
      opened: true,
    });
  }
  await state.product("prefs.set", { key: "notify.toast", value: false });
  let documents = 0;
  page.on("request", (request) => {
    if (request.resourceType() === "document") documents++;
  });
  const socket = await wire(page);
  const entity = (id: string) => {
    const key = `session:${id}`;
    let value: EntityState | undefined;
    for (const frame of socket.received) {
      if (frame.t === "inbox.snapshot") {
        value = (frame.inbox as { entities?: Record<string, EntityState> })
          .entities?.[key];
      } else if (frame.t === "inbox.entities") {
        const entities = frame.entities as
          | Record<string, EntityState>
          | undefined;
        const remove = frame.remove as string[] | undefined;
        if (frame.baseline) value = entities?.[key];
        else {
          if (remove?.includes(key)) value = undefined;
          if (entities?.[key]) value = entities[key];
        }
      }
    }
    return value?.state;
  };
  const pane = page.locator(".otk-messages");
  const switchTo = async (id: string) => {
    await page.getByRole("tab", {
      name: id === a.id ? "Alpha" : id === b.id ? "Beta" : "Gamma",
      exact: true,
    }).click();
    await expect(page).toHaveURL(new RegExp(`${id}$`));
  };
  const startRun = async (id: string, output: string, held = false) => {
    const job = await state.queue([output], held ? "held" : undefined);
    await state.native(`/session/${id}/prompt_async`, "POST", {
      agent: "build",
      model: { providerID: "fake", modelID: "scripted" },
      parts: [{ type: "text", text: `${output} prompt` }],
    });
    return job;
  };
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSession(state, page, a.id);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const held = await startRun(a.id, "Alpha live", true);
  try {
    await expect.poll(() => entity(a.id)).toBe("working");
    // Native working can precede dispatch to the scripted provider. Prove
    // Alpha owns its held reply before enqueueing another session's reply.
    await expect(pane.getByText("Alpha live", { exact: true })).toBeVisible();
    await expect(page.locator(".otk-message-flow")).toHaveAttribute(
      "data-message-count",
      /^(5[0-9]|[6-9][0-9])$/,
    );
    for (const delta of [-1350, -1250]) {
      const rect = (await pane.boundingBox())!;
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      await page.mouse.wheel(0, delta);
      await page.evaluate(() =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
      );
    }
    await page.evaluate(() => {
      const sample = (label: string) => {
        const pane = document.querySelector<HTMLElement>(".otk-messages");
        if (!pane) return { rows: [], bottom: null };
        const root = pane.getBoundingClientRect();
        const rows = Array.from(
          pane.querySelectorAll<HTMLElement>(
            ".otk-message-flow > [data-virtual-key], .otk-message-flow [data-virtual-key]",
          ),
        ).flatMap((row) => {
          const rect = row.getBoundingClientRect();
          return rect.bottom > root.top && rect.top < root.bottom &&
              row.innerText.includes(label)
            ? [{ key: row.dataset.virtualKey!, y: rect.top - root.top }]
            : [];
        });
        return {
          rows,
          bottom: pane.scrollHeight - pane.clientHeight - pane.scrollTop,
        };
      };
      const saved = sample("Alpha seed");
      Object.assign(globalThis, {
        retentionSample: sample,
        retentionSaved: saved,
      });
    });
    const saved = await page.evaluate(() =>
      (globalThis as typeof globalThis & {
        retentionSaved: { rows: { key: string; y: number }[]; bottom: number };
      }).retentionSaved
    );
    expect(saved.bottom).toBeGreaterThan(1300);
    expect(saved.rows.length).toBeGreaterThan(0);
    await switchTo(b.id);
    await startRun(c.id, "Gamma finished away");
    await expect.poll(() => entity(c.id)).toBe("finished");
    const reads = (id: string) =>
      socket.sent.filter(({ frame }) =>
        frame.method === "session.messages" && frame.params?.sessionID === id
      );
    const wholePages = (id: string) =>
      reads(id).filter(({ frame }) => !frame.params?.before).length;
    await expect.poll(() => reads(c.id).length).toBeGreaterThanOrEqual(5);
    const policy = socket.received.find((frame) => frame.t === "welcome")!
      .messages as { coolms: number; preloadms: number };
    // Both ordinary scope deadlines expire in real time on this profile.
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(policy.coolms, policy.preloadms) + 50)
    );
    const verify = async (
      id: string,
      label: string,
      anchor?: { key: string; y: number },
    ) => {
      const prior = wholePages(id);
      socket.hold((frame, request) =>
        request?.method === "session.messages" &&
          request.params?.sessionID === id ||
        frame.t === "load.chunk" &&
          (frame.load as { scope?: { sessionID?: string } }).scope
              ?.sessionID === id
      );
      await page.evaluate(({ id, label }) => {
        type Sample = {
          rows: { key: string; y: number }[];
          bottom: number | null;
        };
        const g = globalThis as typeof globalThis & {
          retentionSample(label: string): Sample;
          retentionFrames?: (Sample & { time: number })[];
        };
        const frames: NonNullable<typeof g.retentionFrames> = [];
        const start = performance.now();
        g.retentionFrames = frames;
        const tick = () => {
          if (g.retentionFrames !== frames || frames.length >= 40) return;
          if (
            location.hash.endsWith(id) &&
            document.querySelector(
              `[data-open-session="${id}"][aria-selected="true"], [data-session="${id}"][aria-current="page"]`,
            )
          ) {
            frames.push({
              time: performance.now() - start,
              ...g.retentionSample(label),
            });
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, { id, label });
      type Sample = {
        time: number;
        rows: { key: string; y: number }[];
        bottom: number | null;
      };
      const frames = () =>
        page.evaluate(() =>
          (globalThis as typeof globalThis & { retentionFrames: Sample[] })
            .retentionFrames
        );
      await switchTo(id);
      await expect.poll(async () => (await frames()).length)
        .toBeGreaterThanOrEqual(4);
      socket.release();
      await expect.poll(async () => (await frames()).length).toBe(40);
      const samples = await frames();
      await info.attach(`${label}-frames`, {
        body: JSON.stringify({ saved, samples }),
        contentType: "application/json",
      });
      expect(
        samples.every((f) => f.rows.length > 0),
        "each accepted frame has intersecting target source",
      ).toBe(true);
      const delta = samples.map((f) =>
        anchor
          ? Math.abs(
            (f.rows.find((r) => r.key === anchor.key)?.y ?? Infinity) -
              anchor.y,
          )
          : f.bottom ?? Infinity
      );
      expect(Math.max(...delta), "maximum first-frame and settled drift")
        .toBeLessThanOrEqual(1);
      if (anchor) {
        const visible = saved.rows.slice(
          0,
          saved.rows.findIndex((row) => row.key === anchor.key) + 1,
        );
        for (const read of visible) {
          const drift = samples.map((frame) =>
            Math.abs(
              (frame.rows.find((row) => row.key === read.key)?.y ?? Infinity) -
                read.y,
            )
          );
          expect(Math.max(...drift), `stable row ${read.key}`)
            .toBeLessThanOrEqual(1);
        }
      }
      expect(wholePages(id)).toBe(prior);
      console.info(
        "RETENTION FRAME",
        JSON.stringify({
          label,
          first: samples[0],
          maxDrift: Math.max(...delta),
        }),
      );
    };
    await verify(a.id, "Alpha seed", saved.rows[0]);
    await switchTo(b.id);
    await verify(c.id, "Gamma");
    expect(documents).toBe(1);
    if (process.env.OTK_RETENTION_SCREENSHOTS === "1") {
      for (
        const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
          "otk-light-stone",
          "stone",
        ]]
      ) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.screenshot({
          path: info.outputPath(`retained-transcript-${name}.png`),
        });
      }
    }
  } finally {
    socket.release();
    await state.release(held.gate);
  }
});
