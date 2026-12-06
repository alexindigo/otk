// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect } from "./state-lint.ts";

function crumbFixture() {
  const dir = "packages/ui/components/";
  return new Map(
    Object.entries({
      "ProjectTabs.tsx": `
      import { createMemo } from "solid-js";
      import CrumbRow from "./CrumbRow.tsx";
      import { bindCrumbItem } from "./crumb-coordinator.ts";
      export default function ProjectTabs(props) {
        const nav = createMemo(() => props.model.taskNavigation());
        const face = (item) => bindCrumbItem(item, props.directory);
        const items = createMemo(() => nav().crumbs.map(face));
        const actions = { onVisible: (keys) => nav().visibleCrumbs(keys).map(face) };
        return <CrumbRow items={items()} actions={actions} />;
      }`,
      "crumb-coordinator.ts": `
      import { lamp } from "@otk/client";
      export function bindCrumbItem(row) {
        const light = lamp(row.lamp);
        if (!('sessionID' in row)) return { ...row, light };
        return { ...row, light };
      }`,
      "CrumbRow.tsx": `
      import { For } from "solid-js";
      import OverflowRow from "./OverflowRow.tsx";
      import Crumb from "./Crumb.tsx";
      export default function CrumbRow(props) {
        return <><For each={props.items.filter(item => item.key)}>{item => <Crumb item={item()} menu />}</For>
          <OverflowRow items={props.items} presented={props.actions.onVisible}
            measure={item => <Crumb item={item()} measure="full" />}
            compactMeasure={item => <Crumb item={item()} measure="compact" />}>
            {item => <Crumb item={item()} />}
          </OverflowRow></>;
      }`,
      "crumb-presentation.ts": `
      export function crumbPresentation(item, menu = false, measure = false) {
        return { light: measure ? "none" as const : item.light,
          dependencies: measure ? undefined : item.dependencies };
      }`,
      "Crumb.tsx": `
      import StatusLight from "./StatusLight.tsx";
      import { crumbPresentation } from "./crumb-presentation.ts";
      export default function Crumb(props) {
        const face = () => crumbPresentation(props.item, props.menu, !!props.measure);
        return <StatusLight state={face().light} dependencies={face().dependencies} />;
      }`,
    }).map(([path, text]) => [dir + path, text]),
  );
}

function lampRules(edit?: [string, string, string]) {
  const sources = crumbFixture();
  if (edit) {
    const [file, from, to] = edit;
    const path = `packages/ui/components/${file}`;
    const text = sources.get(path)!;
    if (!text.includes(from)) throw new Error(`Fixture text missing: ${from}`);
    sources.set(path, text.replaceAll(from, to));
  }
  return inspect(sources).filter(({ path, rule }) =>
    path.endsWith("/Crumb.tsx") && ["S4", "S19"].includes(rule)
  ).map(({ rule }) => rule).sort();
}

Deno.test("S4/S19 follow the same navigation item through the crumb coordinator", () => {
  assertEquals(lampRules(), []);
});

Deno.test("S4/S19 reject a second crumb lamp or count source at every handoff", () => {
  for (
    const edit of [
      ["Crumb.tsx", "state={face().light}", "state={other().light}"],
      ["Crumb.tsx", "face().dependencies", "props.other.dependencies"],
      ["crumb-presentation.ts", "item.light", "other().light"],
      ["crumb-coordinator.ts", "lamp(row.lamp)", "lamp(other().lamp)"],
      [
        "crumb-coordinator.ts",
        "...row, light",
        "...row, light, dependencies: other().dependencies",
      ],
      ["ProjectTabs.tsx", "bindCrumbItem(item,", "bindCrumbItem(other(),"],
      [
        "ProjectTabs.tsx",
        "nav().visibleCrumbs(keys)",
        "otherNav().visibleCrumbs(keys)",
      ],
      ["CrumbRow.tsx", "item={item()}", "item={other()}"],
      [
        "CrumbRow.tsx",
        'item={item()} measure="full"',
        'item={item} measure="full"',
      ],
    ] satisfies [string, string, string][]
  ) {
    assertEquals(lampRules(edit), ["S19", "S4"], edit.join(" -> "));
  }
});
