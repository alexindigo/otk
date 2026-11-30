// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { inspect, verdict, viewSources } from "./state-lint.ts";

const components = "packages/ui/components/";
const prompt = components + "Prompt.tsx";
const css = components + "Prompt.css";
const popover = components + "surface/Popover.tsx";

const shape = `import "./Prompt.css";
import Fit from "./OverflowRow.tsx";
export default function Prompt() {
  return <div class="otk-prompt-actions">
    <Fit class="otk-prompt-fitted-slots" splitAt="settings" singleLine scrollRequired={false} />
    <div class="otk-prompt-steer-slot"><Show when={steer}><button>Steer</button></Show></div>
    <div class={["otk-prompt-send-slot", { "is-join": joined }]}><Primary /></div>
  </div>;
}`;
const tracks = `
.otk-prompt-actions {
  display: grid;
  grid-template-columns: [tools] auto [chips] minmax(0, 1fr) [steer] auto [send] auto;
  grid-template-rows: auto;
}
.otk-prompt-fitted-slots { grid-column: tools / steer; grid-row: 1; }
.otk-prompt-steer-slot { grid-column: steer; grid-row: 1; }
.otk-prompt-send-slot { grid-column: send; grid-row: 1; }
`;

const findings = (rule: string, source: Record<string, string>) =>
  inspect(new Map(Object.entries(source))).filter((d) =>
    String(d.rule) === rule
  );

Deno.test("S14 requires persistent named composer slots in the same explicit row", () => {
  assertEquals(findings("S14", { [prompt]: shape, [css]: tracks }), []);
  for (
    const broken of [
      shape.replace(
        '<div class="otk-prompt-steer-slot"><Show when={steer}><button>Steer</button></Show></div>',
        "<Show when={steer}><button>Steer</button></Show>",
      ),
      shape.replace(
        'class="otk-prompt-steer-slot"',
        'class="otk-prompt-steer-slot" hidden={!steer}',
      ),
      shape.replace("singleLine scrollRequired", "{...options} scrollRequired"),
      shape.replace("<Fit class=", "<ForeignFit class="),
      shape.replace(
        '<div class={["otk-prompt-send-slot", { "is-join": joined }]}><Primary /></div>',
        '{joined && <div class="otk-prompt-send-slot"><Primary /></div>}',
      ),
    ]
  ) {
    const rejects = findings("S14", { [prompt]: broken, [css]: tracks });
    assert(rejects.length > 0, broken);
    assertEquals(verdict(rejects, "report"), 1);
    assertEquals(verdict(rejects, "fail"), 1);
  }
  for (
    const broken of [
      tracks.replace("grid-row: 1;", ""),
      `${tracks}@media (width < 800px) { .shell :is(.otk-prompt-actions) { grid-template-rows: auto auto; } }`,
      `${tracks}.otk-prompt-steer-slot:empty { display: none; }`,
      `${tracks}.otk-prompt-actions.is-busy { grid-auto-flow: row dense; }`,
    ]
  ) assert(findings("S14", { [prompt]: shape, [css]: broken }).length);
});

Deno.test("S15 requires the shared owner on interactive and passive native opening paths", () => {
  const owned =
    `function beforePopoverOpens(event, layer) { owner.admit(event, layer); }
  export default function Popover(props) {
    return <div popover={props.tooltipOnly ? "manual" : "auto"}
      onBeforeToggle={(event) => {
        if (event.newState === "open") {
          releaseLayer = beforePopoverOpens(event, { panel, origin, kind, dismiss });
          return;
        }
      }} />;
  }`;
  assertEquals(findings("S15", { [popover]: owned }), []);
  for (
    const broken of [
      owned.replace("beforePopoverOpens(event, {", "notify(event, {"),
      owned.replace("===", "!=="),
      owned.replace(
        "releaseLayer = beforePopoverOpens",
        "releaseLayer = () => beforePopoverOpens",
      ),
      owned.replace(
        "releaseLayer = beforePopoverOpens",
        "releaseLayer = props.preview || beforePopoverOpens",
      ),
    ]
  ) {
    const rejects = findings("S15", { [popover]: broken });
    assert(rejects.length > 0, broken);
    assertEquals(verdict(rejects, "report"), 1);
    assertEquals(verdict(rejects, "fail"), 1);
  }
  assert(
    findings("S15", {
      [components + "Other.tsx"]: `import Layer from "./surface/Popover.tsx";
      const attrs = { tooltipOnly: true };
      export const Other = () => <Layer {...attrs} label="Alternate help" />;`,
    }).length,
  );
  assertEquals(
    findings("S15", {
      [components + "Other.tsx"]: `import Layer from "./surface/Popover.tsx";
      export const Other = () => <Layer preview panelRole="tooltip" label="Reference" />;`,
    }),
    [],
  );
});

Deno.test("S14 and S15 admit production view owners", async () => {
  assertEquals(
    inspect(await viewSources()).filter(({ rule }) =>
      ["S14", "S15"].includes(rule)
    ),
    [],
  );
});
