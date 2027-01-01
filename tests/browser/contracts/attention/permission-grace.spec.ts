// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentOp } from "@otk/protocol";
import type { Commands } from "../../../support/fixture-control.ts";
import { promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed, tool } from "../../pages/attention.ts";

test.use({
  profile: "contract-attention-permission-grace",
  timezoneId: "America/Los_Angeles",
});
for (const motion of ["on", "system", "preference"] as const) {
  for (const settle of [false, true]) {
    test(
      `attention.permission-grace-${motion}-${
        settle ? "settled" : "persistent"
      }`,
      {
        tag: ["@attention", "@composer", "@sessions"],
      },
      async ({ isolatedState: state, page }, info) => {
        await page.emulateMedia({
          reducedMotion: motion === "system" ? "reduce" : "no-preference",
        });
        await state.product("prefs.set", {
          key: "animationsOff",
          value: motion === "preference",
        });
        const session = await seed(state, "Permission grace owner");
        const frames = await wire(page);
        await openSession(state, page, session.id);
        const metadata = await state.product("session.get", {
          sessionID: session.id,
        });
        const epoch = new Date("2000-01-01T00:00:00Z");
        await page.clock.install({ time: epoch });
        await page.clock.pauseAt(new Date(epoch.getTime() + 1000));
        const step = (
          action: Extract<
            Commands["scenario"]["action"],
            `permission-grace-${string}`
          >,
        ) =>
          state.controller.call<{ requestID: string; blocked: boolean }>(
            "scenario",
            { lease: state.lease.lease, sessionID: session.nativeID, action },
          );
        const isBlocked = (frame: typeof frames.received[number]) => {
          if (frame.t !== "inbox.entities") return false;
          const entity = (frame.entities as
            | Record<string, {
              kind?: string;
              id?: string;
              cause?: string;
              state?: string;
            }>
            | undefined)?.[`session:${session.id}`];
          return entity?.kind === "session" && entity.id === session.id &&
            entity.cause === "permission" && entity.state === "blocked";
        };
        await tool(state, "bash", {
          command: "printf sv3-permission-grace",
          description: "Permission grace probe",
        });
        await state.queue(["Permission grace finished"]);
        await state.native(`/session/${session.id}/prompt_async`, "POST", {
          parts: [{ type: "text", text: "Run the permission grace probe" }],
        });
        // The native input starts the sidecar's clock, not the browser's.
        const before = await step("permission-grace-before");
        const { requestID } = before;
        const observed = (op: "permission.upsert" | "permission.remove") =>
          frames.received.some((frame) => {
            if (frame.t !== "content" || frame.sessionID !== session.id) {
              return false;
            }
            const event = frame.event as ContentOp;
            if (event.op !== op) return false;
            return event.op === "permission.upsert"
              ? event.request.id === requestID
              : event.requestID === requestID;
          });
        await expect.poll(() => observed("permission.upsert")).toBe(true);
        const permissions = await state.product("permission.list", {
          sessionID: session.id,
        });
        expect(permissions.map((request) => request.id)).toEqual([requestID]);
        expect(before.blocked).toBe(false);
        const row = page.locator(`[data-session="${session.id}"]`);
        const dock = page.locator(".otk-permission-dock");
        const lamps = [
          row.locator(".otk-status-light"),
          page.locator('[data-tab="discovered"] .otk-status-light'),
          page.locator(`[data-crumb="${session.id}"] .otk-status-light`),
          page.locator(
            `.otk-project-row[data-server="local"][data-project=${
              JSON.stringify(metadata.directory)
            }] .otk-sidebar-lamp-action .otk-status-light`,
          ),
        ];
        const expectNoBlock = async () => {
          await expect(dock).toHaveCount(0);
          await expect(promptBox(page)).toBeVisible();
          for (const lamp of lamps) {
            await expect(lamp).toHaveCount(1);
            await expect(lamp).not.toHaveAttribute("data-state", "blocked");
          }
          // The open composer owns the request even during grace.
          await expect(
            page.locator(".otk-toast").getByRole("button", {
              name: "Allow once",
              exact: true,
            }),
          ).toHaveCount(0);
          expect(frames.received.some(isBlocked)).toBe(false);
        };
        await expectNoBlock();
        if (motion === "on" && !settle) {
          await page.screenshot({
            path: info.outputPath("sv3-during-grace.png"),
          });
        }
        const reply = () =>
          state.product("permission.reply", {
            sessionID: session.id,
            requestID,
            optionId: "once",
          });
        if (settle) {
          await reply();
          await expect.poll(() => observed("permission.remove")).toBe(true);
          expect((await step("permission-grace-settled")).blocked).toBe(false);
          await expectNoBlock();
        } else {
          expect((await step("permission-grace-persistent")).blocked).toBe(
            true,
          );
          await expect.poll(() => frames.received.some(isBlocked)).toBe(true);
          // No browser time advance can manufacture or delay this state.
          await expect(row).toContainText("P 1");
          await expect(dock).toBeVisible();
          for (const lamp of lamps) {
            await expect(lamp).toHaveAttribute("data-state", "blocked");
          }
          await expect(promptBox(page)).toBeHidden();
          if (motion === "on") {
            for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
              await state.product("prefs.set", { key: "theme", value: theme });
              await expect.poll(async () => {
                await page.clock.runFor(32);
                return await page.locator("html").getAttribute(
                  "data-otk-theme",
                );
              }).toBe(theme);
              await page.screenshot({
                path: info.outputPath(`sv3-${theme}.png`),
              });
            }
          }
          await reply();
        }
        await expect.poll(async () =>
          (await state.native<{ parts: { text?: string }[] }[]>(
            `/session/${session.id}/message`,
          ))
            .some((message) =>
              message.parts.some((part) =>
                part.text === "Permission grace finished"
              )
            )
        ).toBe(true);
        if (settle) expect(frames.received.some(isBlocked)).toBe(false);
      },
    );
  }
}
