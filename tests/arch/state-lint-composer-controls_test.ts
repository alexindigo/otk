// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { inspect, verdict, viewSources } from "./state-lint.ts";

const components = "packages/ui/components/";
const prompt = components + "Prompt.tsx";
const css = components + "Prompt.css";
const popover = components + "surface/Popover.tsx";
const takeovers = components + "ComposerTakeovers.tsx";
const takeoverCss = components + "ComposerTakeovers.css";

const shape = `import "./Prompt.css";
import Fit from "./OverflowRow.tsx";
export default function Prompt() {
  return <div class="otk-prompt-actions">
    <Fit class="otk-prompt-fitted-slots" splitAfter="settings" singleLine scrollRequired={false} />
    <div class="otk-prompt-steer-slot"><Show when={steer}><button>Steer</button></Show></div>
    <div class={["otk-prompt-send-slot", { "is-join": joined }]}><Primary /></div>
  </div>;
}`;
const tracks = `
.otk-prompt-actions {
  display: grid;
  grid-template-columns: [chips] minmax(0, 1fr) [tools] auto [steer] auto [send] auto;
  grid-template-rows: auto;
}
.otk-prompt-fitted-slots { grid-column: chips / steer; grid-row: 1; }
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
      shape.replace('splitAfter="settings"', 'splitAfter="attach"'),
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
      tracks.replace(
        "[chips] minmax(0, 1fr) [tools] auto",
        "[tools] auto [chips] minmax(0, 1fr)",
      ),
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

Deno.test("S14 keeps the takeover destination and live reservations on one row", () => {
  const header = `import "./ComposerTakeovers.css";
  export const Header = () => <div class="otk-composer-activity-line">
    <div class="otk-composer-route"><Target /></div>
    <div class="otk-composer-live-slot"><Show when={busy}><LiveWork /></Show></div>
  </div>;`;
  const layout = `
    .otk-composer-activity-line {
      display: grid;
      grid-template-columns: [route] fit-content(var(--composer-route-limit)) [live] minmax(0, 1fr);
      grid-template-rows: auto;
    }
    .otk-composer-route { grid-column: route; grid-row: 1; }
    .otk-composer-live-slot { grid-column: live; grid-row: 1; display: flex; flex-wrap: nowrap; }
    .otk-composer-live-controls { display: flex; flex-wrap: nowrap; }
    @container composer-activity (inline-size < 18em) {
      .otk-composer-activity-line { --composer-route-limit: 40%; }
    }
  `;
  assertEquals(
    findings("S14", { [takeovers]: header, [takeoverCss]: layout }),
    [],
  );
  const historical = `
    .otk-composer-activity-line { display: flex; }
    .otk-composer-live-slot:empty { display: none; }
    @container composer-activity (inline-size < 33em) {
      .otk-composer-activity-line { flex-wrap: wrap; }
      .otk-composer-route { flex-basis: 100%; }
    }
    @container composer-activity (inline-size < 16em) {
      .otk-composer-live-slot { flex-wrap: wrap; }
    }
  `;
  for (
    const broken of [
      historical,
      `${layout}.otk-composer-live-slot:empty { display: none; }`,
      `${layout}@container composer-activity (inline-size < 16em) { .otk-composer-live-slot { flex-flow: row wrap; } }`,
      `${layout}@container composer-activity (inline-size < 16em) { .otk-composer-live-controls { flex-wrap: wrap; } }`,
      `${layout}.otk-composer-activity-line:has(button) { grid-template-rows: auto auto; }`,
      `${layout}@container composer-activity (inline-size < 18em) { .otk-composer-activity-line:has(button) { --composer-route-limit: 30%; } }`,
    ]
  ) {
    const rejects = findings("S14", {
      [takeovers]: header,
      [takeoverCss]: broken,
    });
    assert(rejects.length, broken);
    assertEquals(verdict(rejects, "report"), 1);
    assertEquals(verdict(rejects, "fail"), 1);
  }
  for (
    const broken of [
      header.replace(
        '<div class="otk-composer-live-slot">',
        '<div class="otk-composer-live-slot" {...options}>',
      ),
      header.replace(
        '<div class="otk-composer-live-slot"><Show when={busy}><LiveWork /></Show></div>',
        '{busy && <div class="otk-composer-live-slot"><LiveWork /></div>}',
      ),
    ]
  ) {
    assert(
      findings("S14", { [takeovers]: broken, [takeoverCss]: layout }).length,
      broken,
    );
  }
});

Deno.test("S14 and S15 admit production view owners", async () => {
  assertEquals(
    inspect(await viewSources()).filter(({ rule }) =>
      ["S14", "S15"].includes(rule)
    ),
    [],
  );
});
