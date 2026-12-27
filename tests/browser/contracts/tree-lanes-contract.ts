// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator } from "@playwright/test";

export interface TreeLaneFinding {
  rule: "child-junction" | "trigger" | "continuity" | "dangling" | "step";
  row: string;
  detail: string;
}

/** Measure the mounted preorder rows; compare lane/paint boxes, not screenshots. */
export async function treeLaneFindings(
  scope: Locator,
): Promise<TreeLaneFinding[]> {
  return await scope.evaluate((scope) => {
    const findings: TreeLaneFinding[] = [];
    const near = (a: number, b: number) => Math.abs(a - b) <= .5;
    const box = (element: Element) => element.getBoundingClientRect();
    const x = (rect: DOMRect) => rect.left + rect.width / 2;
    const y = (rect: DOMRect) => rect.top + rect.height / 2;
    const rows = Array.from(scope.querySelectorAll<HTMLElement>(
      ".otk-tree-row:not(.is-compact)",
    )).filter((row) => !row.matches(".is-gap") || box(row).height > 0);
    if (!rows.length) {
      return [{ rule: "step", row: "tree", detail: "no lane rows rendered" }];
    }
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;inline-size:var(--tree-indent)";
    rows[0].append(probe);
    const indent = box(probe).width;
    probe.remove();
    const geometry = rows.map((row, i) => {
      const own = (selector: string) =>
        row.querySelector(`:scope > ${selector}`);
      const rect = box(row);
      const segments = Array.from(row.querySelectorAll("[data-lane-segment]"))
        .filter((lane) => lane.closest(".otk-tree-row") === row);
      const name = row.querySelector("[data-row-title]")?.textContent?.trim() ||
        `${i + 1}: ${row.textContent?.trim().slice(0, 60)}`;
      const junction = own(".otk-tree-junction");
      const node = own(".otk-tree-frame > .otk-tree-node-lane");
      const trigger = own(".otk-tree-trigger-slot") ??
        own("button.otk-tree-trigger");
      const outgoing = row.classList.contains("is-outgoing");
      const paint = segments.flatMap((lane) => {
        const parts = Array.from(lane.querySelectorAll("[data-lane-paint]"))
          .filter((part) => getComputedStyle(part).backgroundImage !== "none")
          .map(box).filter((part) => part.height > 0 && part.width > 0);
        const starts = parts.some((p) => near(p.top, rect.top));
        const ends = parts.some((p) => near(p.bottom, rect.bottom));
        if (
          starts !== lane.matches(".is-through, .is-tee, .is-elbow") ||
          ends !== lane.matches(".is-through, .is-tee, .is-stem")
        ) {
          findings.push({
            rule: "continuity",
            row: name,
            detail:
              `${lane.className} has unexpected paint boundaries (start: ${starts}, end: ${ends})`,
          });
        }
        return parts;
      });
      const ends = paint.filter((p) => near(p.bottom, rect.bottom)).map(x);
      const boxOrigin = row.classList.contains("is-box-origin");
      if (junction?.matches(".is-branch-open")) {
        if (boxOrigin) {
          // Box-origin open folds paint an unbroken dotted stem straight from
          // the box's bottom center to the row's end, continuing in the
          // children's lane without a branch turn.
          const glyph = trigger?.querySelector(".otk-disclosure-icon svg, svg");
          const turn = own(".otk-tree-branch-turn");
          const descent = Array.from(junction.querySelectorAll(
            ".otk-tree-lower[data-lane-paint], .otk-tree-lane-extension[data-lane-paint]",
          )).filter((part) => box(part).height > 0);
          const center = glyph ? x(box(glyph)) : NaN;
          let bottom = glyph ? box(glyph).bottom : NaN;
          const joined = descent.length > 0 && descent.every((part) => {
            const bounds = box(part), style = getComputedStyle(part);
            const dotted = (style.backgroundImage !== "none" &&
              style.backgroundSize === "1px 2px") ||
              (style.borderInlineStartStyle === "dotted" &&
                parseFloat(style.borderInlineStartWidth) > 0);
            const ok = near(x(bounds), center) && near(bottom, bounds.top) &&
              style.visibility === "visible" && dotted;
            bottom = bounds.bottom;
            return ok;
          });
          if (
            !turn && glyph && joined && near(bottom, rect.bottom) &&
            near(center, x(box(junction)))
          ) {
            if (!ends.some((end) => near(end, center))) ends.push(center);
          } else {
            findings.push({
              rule: "continuity",
              row: name,
              detail:
                "box-origin open fold does not paint an unbroken dotted stem from the box to the row end",
            });
          }
        } else {
          // An opened fold routes from the box to the child lane along the
          // bottom of the row. Accept that endpoint only if the route is painted
          // and every join is continuous; ordinary straight lanes still match
          // across row boundaries below.
          const glyph = trigger?.querySelector(".otk-disclosure-icon svg, svg");
          const turn = own(".otk-tree-branch-turn[data-lane-paint]");
          const descent = Array.from(junction.querySelectorAll(
            ".otk-tree-lower[data-lane-paint], .otk-tree-lane-extension[data-lane-paint]",
          )).filter((part) => box(part).height > 0);
          const turnBox = turn && box(turn);
          const from = turnBox && (outgoing ? turnBox.right : turnBox.left);
          const to = turnBox && (outgoing ? turnBox.left : turnBox.right);
          let bottom = glyph ? box(glyph).bottom : NaN;
          const joined = descent.length > 0 && descent.every((part) => {
            const bounds = box(part), style = getComputedStyle(part);
            const ok = from !== null && near(x(bounds), from) &&
              near(bottom, bounds.top) && style.visibility === "visible" &&
              style.borderInlineStartStyle === "dotted" &&
              parseFloat(style.borderInlineStartWidth) > 0;
            bottom = bounds.bottom;
            return ok;
          });
          if (
            turn && turnBox && glyph && node && from !== null && to !== null &&
            joined && getComputedStyle(turn).visibility === "visible" &&
            getComputedStyle(turn).borderBlockEndStyle === "dotted" &&
            parseFloat(getComputedStyle(turn).borderBlockEndWidth) > 0 &&
            near(from, x(box(glyph))) && near(to, x(box(node))) &&
            near(turnBox.bottom, bottom) && near(turnBox.bottom, rect.bottom)
          ) {
            ends.push(to);
          } else {
            findings.push({
              rule: "continuity",
              row: name,
              detail: "open fold does not paint from the box to the child lane",
            });
          }
        }
      }
      return {
        name,
        boxOrigin,
        incomingLane: boxOrigin
          ? row.querySelector(
            ":scope > .otk-tree-lanes > .otk-tree-lane:is(.is-tee, .is-elbow)",
          )
          : null,
        gap: row.matches(".is-gap"),
        depth: Number(row.dataset.treeDepth),
        outgoing,
        rect,
        junction,
        line: own(".otk-tree-junction > .otk-tree-junction-line"),
        node,
        trigger,
        starts: paint.filter((p) => near(p.top, rect.top)).map(x),
        ends,
      };
    });
    const parents = [
      new Map<number, typeof geometry[number]>(),
      new Map<number, typeof geometry[number]>(),
    ];
    for (const [i, entry] of geometry.entries()) {
      const {
        name: row,
        gap: isGap,
        junction,
        node,
        line,
        depth,
        outgoing,
        trigger,
      } = entry;
      const report = (rule: TreeLaneFinding["rule"], detail: string) =>
        findings.push({ rule, row, detail });
      if (
        !junction || !node || !line || !Number.isInteger(depth) || indent <= 0
      ) {
        report("step", "missing lane cells, depth or positive lane width");
        continue;
      }
      const axis = x(box(junction));
      const sameDirection = parents[Number(outgoing)];
      const parent = sameDirection.get(depth - 1);
      if (!isGap) sameDirection.set(depth, entry);
      if (junction.matches(".is-tee, .is-elbow")) {
        if (!parent?.node) {
          report("child-junction", "missing the parent node lane");
        } else {
          const dx = axis - x(box(parent.node));
          if (!near(dx, 0)) report("child-junction", `axis delta ${dx} CSS px`);
        }
      }
      if (entry.incomingLane) {
        if (!parent?.junction) {
          report("child-junction", "missing the parent box lane");
        } else {
          const dx = x(box(entry.incomingLane)) - x(box(parent.junction));
          if (!near(dx, 0)) {
            report("child-junction", `box-origin axis delta ${dx} CSS px`);
          }
        }
      }
      if (parent?.junction && !isGap) {
        const dx = axis - x(box(parent.junction));
        const step = outgoing ? -indent : indent;
        if (!near(dx, step)) report("step", `${dx} instead of ${step} CSS px`);
      }
      if (trigger) {
        const glyph = trigger.querySelector(".otk-disclosure-icon svg, svg");
        if (!glyph) report("trigger", "missing box glyph");
        else {
          const dx = x(box(glyph)) - axis;
          const dy = y(box(glyph)) - y(box(line));
          if (!near(dx, 0) || !near(dy, 0)) {
            report("trigger", `centre delta (${dx}, ${dy}) CSS px`);
          }
        }
        if (trigger.matches(".otk-tree-trigger")) {
          const art = trigger.children[1];
          if (!art || !near(x(box(art)), x(box(node)))) {
            report(
              "trigger",
              "spanning trigger's artwork leaves the node lane",
            );
          }
        }
      }
      const previous = geometry[i - 1];
      if (
        !previous || depth === 0 && !isGap || previous.outgoing !== outgoing
      ) continue;
      const gap = entry.rect.top - previous.rect.bottom;
      if (!near(gap, 0)) report("continuity", `row gap ${gap} CSS px`);
      for (const start of entry.starts) {
        if (!previous.ends.some((end) => near(start, end))) {
          report("continuity", `no incoming paint at x=${start}`);
        }
      }
      for (const end of previous.ends) {
        if (!entry.starts.some((start) => near(start, end))) {
          report("dangling", `paint from ${previous.name} stops at x=${end}`);
        }
      }
    }
    return findings;
  });
}
