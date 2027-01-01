// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityState, ServerFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { questions, seed, tool } from "../../pages/attention.ts";

for (const kind of ["question", "permission", "form"] as const) {
  test.describe(`${kind} dock header`, () => {
    test.use({
      profile: kind === "form"
        ? "contract-typed-forms"
        : "contract-attention-native",
    });

    test(`attention.takeover-header-stays-put-${kind}`, {
      tag: ["@attention", "@isolated"],
    }, async ({ isolatedState: state, page }, info) => {
      const id = kind === "form"
        ? "tstv1-forms"
        : (await seed(state, "Review the change before deployment")).id;
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Release configuration and dependency review",
        sessions: [id],
      });
      await state.product("prefs.set", { key: "animationsOff", value: true });
      await state.product("prefs.set", { key: "theme", value: "otk-dark" });
      const socket = await wire(page);
      await openSession(state, page, id, {
        leftCollapsed: true,
        rightCollapsed: true,
      });
      if (kind !== "form") {
        if (kind === "permission") {
          await tool(state, "read", {
            filePath: `${state.directory}/README.md`,
          });
        } else {
          await tool(state, "question", { questions: [questions[0]] });
        }
        await state.native(`/session/${id}/prompt_async`, "POST", {
          parts: [{ type: "text", text: "Review the deployment" }],
        });
      }
      const dock = page.locator(`.otk-${kind}-dock`);
      const shells = page.locator(".otk-live-work-trigger");
      await expect(dock).toBeVisible();
      await expect(shells).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        "otk-dark",
      );

      // Keep the actual request open; vary only its independent live-work
      // publication. This exercises the same client projection on both natives.
      const frames = socket.received as unknown as ServerFrame[];
      const snapshot = [...frames].reverse().find((frame) =>
        frame.t === "inbox.snapshot"
      )!;
      const entityFrames = frames.filter((
        frame,
      ): frame is Extract<ServerFrame, { t: "inbox.entities" }> =>
        frame.t === "inbox.entities" && frame.generation === snapshot.generation
      );
      const sessionKey = `session:${id}`;
      const latestSession = [...entityFrames].reverse().find((frame) =>
        frame.entities?.[sessionKey] !== undefined
      )?.entities?.[sessionKey];
      const entity = latestSession ?? snapshot.inbox.entities?.[sessionKey];
      expect(entity).toBeDefined();
      let entityRevision = Math.max(
        snapshot.entityRevision ?? 0,
        ...entityFrames.map((frame) => frame.entityRevision),
      );
      socket.hold((frame) =>
        frame.t === "inbox.patch" || frame.t === "inbox.snapshot" ||
        frame.t === "inbox.entities"
      );
      const publish = (value: EntityState) =>
        socket.fault({
          t: "inbox.entities",
          generation: snapshot.generation,
          entityRevision: ++entityRevision,
          live: true,
          entities: { [`${value.kind}:${value.id}`]: value },
        });

      const measure = () =>
        dock.evaluate((surface) => {
          const view = surface.closest(".otk-session-view")!;
          function rect(element: Element) {
            const { x, y, width, height } = element.getBoundingClientRect();
            return [x, y, width, height];
          }
          return {
            header: rect(view.querySelector(".otk-composer-activity-line")!),
            route: rect(view.querySelector(".otk-composer-target")!),
            live: rect(view.querySelector(".otk-composer-live-slot")!),
            dock: rect(surface),
            dockHeader: rect(surface.querySelector(".otk-takeover-header")!),
            transcript: rect(view.querySelector(".otk-transcript-viewport")!),
          };
        });
      const capture = async (stage: "empty" | "full") => {
        const samples = new Map<number, Awaited<ReturnType<typeof measure>>>();
        for (const width of [1280, 800, 420]) {
          await page.setViewportSize({ width, height: 800 });
          const boxes = await measure();
          samples.set(width, boxes);
          if (stage === "full") {
            await expect(shells).toBeInViewport({ ratio: 1 });
            const pill = (await shells.boundingBox())!;
            expect.soft(
              Math.abs(
                pill.y + pill.height / 2 - boxes.header[1] -
                  boxes.header[3] / 2,
              ),
              `${kind} ${width}: running shells left the destination row`,
            ).toBeLessThanOrEqual(.5);
          }
          await page.screenshot({
            path: info.outputPath(
              `takeover-${kind}-${width}-${stage}-dark.png`,
            ),
          });
        }
        return samples;
      };
      const empty = await capture("empty");
      publish({
        ...entity!,
        composerLink: "running",
        shells: {
          state: "working",
          count: 1,
          items: [{ id: "header-shell", label: "Shell", title: "Check build" }],
        },
      });
      await expect(shells).toHaveAccessibleName("Running work: 1 shell");
      const full = await capture("full");
      for (const [width, before] of empty) {
        const after = full.get(width)!;
        for (const [key, values] of Object.entries(before)) {
          const actual = after[key as keyof typeof after];
          expect.soft(
            Math.max(...values.map((value, i) => Math.abs(value - actual[i]))),
            `${kind} ${width} ${key}: ${values} -> ${actual}`,
          ).toBeLessThanOrEqual(.5);
        }
      }
    });
  });
}
