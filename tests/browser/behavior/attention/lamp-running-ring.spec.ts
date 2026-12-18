// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { scenario } from "../../pages/attention.ts";

test.use({ profile: "contract-attention-lights" });

async function measureLampBox(lamp: Locator) {
  return await lamp.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });
}

async function measureOrbitGeometry(lamp: Locator) {
  return await lamp.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const body = el.querySelector(".otk-lamp-body")!.getBoundingClientRect();
    const orbitEl = el.querySelector(".otk-lamp-orbit") as HTMLElement;
    const orbit = orbitEl.getBoundingClientRect();
    const style = getComputedStyle(orbitEl);
    const rootStyle = getComputedStyle(document.documentElement);
    // Resolve var(--otk-fg) to its computed rgb(...) string via a probe style.
    const probe = document.createElement("span");
    probe.style.color = "var(--otk-fg)";
    probe.style.display = "none";
    document.body.appendChild(probe);
    const expectedFg = getComputedStyle(probe).color;
    probe.remove();
    return {
      lampWidth: box.width,
      lampHeight: box.height,
      dx: Math.abs(
        (orbit.left + orbit.width / 2) - (body.left + body.width / 2),
      ),
      dy: Math.abs(
        (orbit.top + orbit.height / 2) - (body.top + body.height / 2),
      ),
      leftGap: body.left - orbit.left,
      rightGap: orbit.right - body.right,
      topGap: body.top - orbit.top,
      bottomGap: orbit.bottom - body.bottom,
      orbitWidth: orbit.width,
      bodyWidth: body.width,
      borderTopColor: style.borderTopColor,
      borderBottomColor: style.borderBottomColor,
      expectedFg,
      animationName: style.animationName,
      animationIterationCount: style.animationIterationCount,
      theme: rootStyle.getPropertyValue("--otk-fg").trim(),
    };
  });
}

test(
  "attention.non-green-lamps-show-spinning-ring-when-work-runs-underneath",
  { tag: ["@attention", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const { entries } = await state.observe<
      { entries: { id: string; directory: string }[] }
    >();
    const directory = entries[0].directory;
    await state.product("projects.visit", { directory, active: true });
    await state.product("prefs.set", { key: "notify.toast", value: false });
    await state.product("prefs.set", { key: "animationsOff", value: false });

    const mixedTask = await state.product("tasks.create", {
      directory,
      name: "Mixed",
      sessions: ["tstv1-otk", "tstv1-running", "tstv1-done"],
    });
    const greenTask = await state.product("tasks.create", {
      directory,
      name: "Green",
      sessions: ["tstv1-green-tab"],
    });
    const yellowOnlyTask = await state.product("tasks.create", {
      directory,
      name: "YellowOnly",
      sessions: ["tstv1-amber-tab"],
    });

    await openSession(state, page, "tstv1-otk");

    const projectLamp = page.locator(
      `.otk-project-row[data-project=${
        JSON.stringify(directory)
      }] .otk-status-light`,
    );
    const mixedTabLamp = page.locator(
      `[data-tab="${mixedTask.id}"] .otk-status-light`,
    );
    const greenTabLamp = page.locator(
      `[data-tab="${greenTask.id}"] .otk-status-light`,
    );
    const yellowOnlyTabLamp = page.locator(
      `[data-tab="${yellowOnlyTask.id}"] .otk-status-light`,
    );

    await expect(projectLamp).toHaveAttribute("data-state", "none");
    await expect(mixedTabLamp).toHaveAttribute("data-state", "none");

    // Capture baseline lamp box sizes before any running ring mounts.
    const quietProjectBox = await measureLampBox(projectLamp);
    const quietTabBox = await measureLampBox(mixedTabLamp);

    // (a) Green working lamp has NO spinning ring.
    await scenario(state, "hold", "tstv1-green-tab");
    await expect(greenTabLamp).toHaveAttribute("data-state", "working");
    await expect(greenTabLamp).not.toHaveAttribute("data-running", "true");
    await expect(greenTabLamp.locator(".otk-lamp-orbit")).toHaveCount(0);
    await expect(greenTabLamp).toHaveAttribute("aria-label", "Working");

    // (c) Yellow finished lamp with counts.working === 0 has NO spinning ring.
    await scenario(state, "hold", "tstv1-amber-tab");
    await scenario(state, "release", "tstv1-amber-tab");
    await expect(yellowOnlyTabLamp).toHaveAttribute("data-state", "finished");
    await expect(yellowOnlyTabLamp).not.toHaveAttribute("data-running", "true");
    await expect(yellowOnlyTabLamp.locator(".otk-lamp-orbit")).toHaveCount(0);
    await expect(yellowOnlyTabLamp).toHaveAttribute(
      "aria-label",
      "Finished, not seen",
    );

    // (b) Finished (yellow) lamp with counts.working > 0 renders centered
    // spinning var(--otk-fg) ring with zero layout shift on both normal & small lamps.
    await scenario(state, "hold", "tstv1-running");
    await scenario(state, "hold", "tstv1-done");
    await scenario(state, "release", "tstv1-done");

    let darkBorderTopColor = "";
    for (
      const [lamp, quiet] of [
        [projectLamp, quietProjectBox],
        [mixedTabLamp, quietTabBox],
      ] as const
    ) {
      await expect(lamp).toHaveAttribute("data-state", "finished");
      await expect(lamp).toHaveAttribute("data-running", "true");
      await expect(lamp).toHaveAttribute(
        "aria-label",
        "Finished, not seen, work running",
      );
      await expect(lamp.locator(".otk-lamp-orbit")).toHaveCount(1);
      await expect(lamp.locator(".otk-lamp-orbit")).toBeVisible();

      const g = await measureOrbitGeometry(lamp);
      if (!darkBorderTopColor) darkBorderTopColor = g.borderTopColor;
      expect(Math.abs(g.lampWidth - quiet.width)).toBeLessThanOrEqual(0.01);
      expect(Math.abs(g.lampHeight - quiet.height)).toBeLessThanOrEqual(0.01);
      expect(g.dx).toBeLessThanOrEqual(0.5);
      expect(g.dy).toBeLessThanOrEqual(0.5);
      expect(g.orbitWidth).toBeGreaterThan(g.bodyWidth + 3);
      expect(Math.abs(g.leftGap - g.rightGap)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(g.topGap - g.bottomGap)).toBeLessThanOrEqual(0.5);
      expect(g.borderTopColor).toBe(g.expectedFg);
      expect(g.animationName).toBe("otk-lamp-orbit");
      expect(g.animationIterationCount).toBe("infinite");
    }

    // Verify var(--otk-fg) adapts cleanly in light theme too.
    await state.product("prefs.set", { key: "theme", value: "otk-light" });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-theme",
      "otk-light",
    );
    const lightGeom = await measureOrbitGeometry(projectLamp);
    expect(lightGeom.borderTopColor).toBe(lightGeom.expectedFg);
    expect(lightGeom.borderTopColor).not.toBe(darkBorderTopColor);

    // Verify reduced motion / animationsOff pauses rotation and keeps a static ring.
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-animations-off",
      "",
    );
    const staticGeom = await measureOrbitGeometry(projectLamp);
    expect(staticGeom.animationName).toBe("none");
    expect(staticGeom.borderBottomColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(staticGeom.leftGap).toBeGreaterThanOrEqual(2);
    expect(staticGeom.leftGap).toBeLessThanOrEqual(4);
    expect(Math.abs(staticGeom.leftGap - staticGeom.rightGap))
      .toBeLessThanOrEqual(0.5);
    expect(Math.abs(staticGeom.topGap - staticGeom.bottomGap))
      .toBeLessThanOrEqual(0.5);

    // Restore dark + animations on for blocked transition check.
    await state.product("prefs.set", { key: "animationsOff", value: false });
    await state.product("prefs.set", { key: "theme", value: "otk-dark" });

    // Blocked (red) lamp with counts.working > 0 shows ring; releasing running work removes ring.
    await scenario(state, "freeze", "tstv1-blocked");
    await state.product("tasks.addSession", {
      id: mixedTask.id,
      sessionID: "tstv1-blocked",
    });
    await expect(mixedTabLamp).toHaveAttribute("data-state", "blocked");
    await expect(mixedTabLamp).toHaveAttribute("data-running", "true");
    await expect(mixedTabLamp).toHaveAttribute(
      "aria-label",
      "Needs you, work running",
    );
    await expect(mixedTabLamp.locator(".otk-lamp-orbit")).toHaveCount(1);

    // Release the running sibling in Mixed AND Green so counts.working drops to 0.
    await scenario(state, "release", "tstv1-running");
    await scenario(state, "release", "tstv1-green-tab");
    await expect(mixedTabLamp).toHaveAttribute("data-state", "blocked");
    await expect(mixedTabLamp).not.toHaveAttribute("data-running", "true");
    await expect(mixedTabLamp.locator(".otk-lamp-orbit")).toHaveCount(0);
    await expect(mixedTabLamp).toHaveAttribute("aria-label", "Needs you");
    await expect(projectLamp).toHaveAttribute("data-state", "blocked");
    await expect(projectLamp).not.toHaveAttribute("data-running", "true");
    await expect(projectLamp.locator(".otk-lamp-orbit")).toHaveCount(0);
  },
);
