// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { inspect, verdict, viewSources } from "./state-lint.ts";

const components = "packages/ui/components/";
const prompt = components + "Prompt.tsx";
const footer = components + "prompt/footer/";
const popover = components + "surface/Popover.tsx";
const takeovers = components + "ComposerTakeovers.tsx";
const takeoverCss = components + "ComposerTakeovers.css";

Deno.test("S9 follows the D102 terminal binding and rejects a leaf mirror or unguarded toggle", async () => {
  const composerPath = footer + "ComposerFooter.tsx";
  const binder = components + "prompt/footer-binding.ts";
  const leafPath = footer + "TerminalControl.tsx";
  const splitBinding = await Deno.readTextFile(binder).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return undefined;
  });
  const paths = [composerPath, leafPath, footer + "ControlsGroup.tsx"];
  if (splitBinding) paths.push(prompt, binder);
  const actual = Object.fromEntries(
    await Promise.all(
      paths.map(async (path) => [path, await Deno.readTextFile(path)] as const),
    ),
  );
  assertEquals(findings("S9", actual), []);
  const mirrors = actual[leafPath].replace(
    "return props.expanded;",
    "return copy();",
  )
    .replace(
      "  return (",
      "  const [copy] = createSignal(props.expanded);\n  return (",
    );
  assert(mirrors.includes("return copy();"));
  const bindingPath = splitBinding ? binder : composerPath;
  const unguarded = actual[bindingPath].replace(
    "if (!terminalEnabled()) return;",
    "",
  );
  assert(unguarded !== actual[bindingPath]);
  for (
    const mutant of [{ [leafPath]: mirrors }, { [bindingPath]: unguarded }]
  ) {
    assert(
      findings("S9", { ...actual, ...mutant }).some((finding) =>
        finding.path === leafPath &&
        finding.operation === "unowned surface port"
      ),
    );
  }
  const coordinator = `import Footer from "./prompt/footer/ComposerFooter.tsx";
    import { bindComposerFooter } from "./prompt/footer-binding.ts";
    function Composer(ctx, registry) {
      const bound = bindComposerFooter(ctx, registry);
      return <Footer terminal={bound.terminal} />;
    }`;
  const producer = splitBinding ?? actual[composerPath].slice(
    0,
    actual[composerPath].indexOf("export default function ComposerFooter"),
  );
  const split = {
    ...actual,
    [prompt]: coordinator,
    [binder]: producer,
    [composerPath]: `import Controls from "./ControlsGroup.tsx";
      export default function Footer(props) { return <Controls terminal={props.terminal} />; }`,
  };
  assertEquals(findings("S9", split), []);
  for (
    const mutant of [
      { [leafPath]: mirrors },
      { [binder]: producer.replace("if (!terminalEnabled()) return;", "") },
      {
        [binder]: split[binder].replace(
          'const terminalCommand = "prompt.terminal"',
          'const terminalCommand = "other.terminal"',
        ),
      },
      { [prompt]: coordinator.replace("bound.terminal", "ctx.terminal") },
      {
        [binder]: producer.replace(
          "  return {\n    selection,",
          "  const shadow = {\n    selection,",
        ).replace(
          /\n}\s*$/,
          "\n  return { ...shadow, terminal: undefined };\n}\n",
        ),
      },
      {
        [binder]: producer.replace(
          "terminalDockID(ctx.sessionID())",
          '"unrelated-panel"',
        ),
      },
    ]
  ) {
    assert(
      findings("S9", { ...split, ...mutant }).some((finding) =>
        finding.path === leafPath &&
        finding.operation === "unowned surface port"
      ),
    );
  }
});

Deno.test("S9 accepts only the selected session entity as the terminal highlight source", async () => {
  const binder = components + "prompt/footer-binding.ts";
  const leaf = footer + "TerminalControl.tsx";
  const actual = Object.fromEntries(
    await Promise.all(
      [
        prompt,
        binder,
        leaf,
        footer + "ComposerFooter.tsx",
        footer + "ControlsGroup.tsx",
      ]
        .map(async (path) => [path, await Deno.readTextFile(path)] as const),
    ),
  );
  assertEquals(findings("S9", actual), []);
  for (
    const [path, before, after] of [
      [leaf, "highlighted={props.present}", "highlighted={props.expanded}"],
      [
        binder,
        "return terminals().present;",
        'return box()?.mode !== "closed";',
      ],
      [
        binder,
        'entityKey("session", ctx.sessionID())',
        'entityKey("task", ctx.sessionID())',
      ],
      [
        binder,
        'entityKey("session", ctx.sessionID())',
        'entityKey("session", "someone-else")',
      ],
      [binder, "sessionTerminals(", "sessionShells("],
      [
        binder,
        `sessionTerminals(\n        ctx.entities?.(),\n        entityKey("session", ctx.sessionID()),\n      )`,
        `ctx.entities?.()?.get(entityKey("session", ctx.sessionID()))?.terminals`,
      ],
    ] as const
  ) {
    const mutant = actual[path].replace(before, after);
    assert(mutant !== actual[path]);
    assert(
      findings("S9", { ...actual, [path]: mutant }).some((finding) =>
        finding.path === leaf && finding.operation === "unowned surface port"
      ),
    );
  }
});

const shape = {
  [prompt]: `import Footer from "./prompt/footer/ComposerFooter.tsx";
    export default function Prompt() { return <form><Footer /></form>; }`,
  [footer + "ComposerFooter.tsx"]: `import Settings from "./SettingsGroup.tsx";
    import Controls from "./ControlsGroup.tsx";
    export default function Footer() { return <div class="otk-prompt-actions"><Settings /><Controls /></div>; }`,
  [footer + "ComposerFooter.css"]:
    `.otk-prompt-actions { display: grid; grid-template-columns: minmax(0, 1fr) max-content; grid-template-rows: auto; }`,
  [footer + "ControlsGroup.tsx"]:
    `import AttachControl from "./AttachControl.tsx";
    import TerminalControl from "./TerminalControl.tsx";
    import SubmitControl from "./SubmitControl.tsx";
    export default function Controls(props) { return <div class="otk-composer-controls">
      <div class="otk-composer-attach-slot"><Show when={props.attach}>{(attach) => <AttachControl {...attach()} />}</Show></div>
      <div class="otk-composer-terminal-slot"><Show when={props.terminal}>{(terminal) => <TerminalControl {...terminal()} />}</Show></div>
      <div class="otk-composer-submit-slot"><SubmitControl {...props.submit} /></div>
    </div>; }`,
  [footer + "ControlsGroup.css"]:
    `.otk-composer-controls { display: flex; flex-wrap: nowrap; }
    .otk-composer-attach-slot, .otk-composer-terminal-slot, .otk-composer-submit-slot { display: grid; flex: none; }`,
};

const findings = (rule: string, source: Record<string, string>) =>
  inspect(new Map(Object.entries(source))).filter((d) =>
    String(d.rule) === rule
  );

Deno.test("S14 requires D102's independent groups, fixed slots and data-only leaves", () => {
  assertEquals(findings("S14", shape), []);
  const controls = footer + "ControlsGroup.tsx",
    css = footer + "ControlsGroup.css";
  for (
    const broken of [
      {
        [prompt]:
          `import Fit from "./OverflowRow.tsx"; export default () => <Fit items={settingsAndTools} />;`,
      },
      {
        [controls]: shape[controls].replace(
          "when={props.attach}",
          "when={wide && props.attach}",
        ),
      },
      {
        [controls]: shape[controls].replace(
          'class="otk-composer-attach-slot"',
          'class="otk-composer-attach-slot" hidden={!wide}',
        ),
      },
      {
        [controls]: shape[controls].replace(
          "otk-composer-attach-slot",
          "otk-composer-terminal-slot",
        ),
      },
      {
        [css]: shape[css] +
          "@media(width < 800px) { .otk-composer-attach-slot { display:none; } }",
      },
      { [css]: shape[css] + ".otk-composer-attach-slot { order: 2; }" },
      { [css]: shape[css] + ".otk-composer-attach-slot { flex-shrink: 1; }" },
      {
        [css]: shape[css] +
          ".otk-composer-attach-slot:focus-within { flex: 0 1 auto; }",
      },
      {
        [controls]: shape[controls].replace(
          'return <div class="otk-composer-controls">',
          'return <Show when={!props.busy}><div class="otk-composer-controls">',
        ).replace("</div>; }", "</div></Show>; }"),
      },
      {
        [controls]: shape[controls].replace(
          "function Controls(props) {",
          'function Controls(props) { const attach = "terminal";',
        ).replace("when={props.attach}", "when={props[attach]}"),
      },
      {
        [footer + "AttachControl.tsx"]:
          `import { createComposerSelection } from "@otk/client";`,
      },
      {
        [footer + "AttachControl.tsx"]:
          `import Terminal from "./TerminalControl.tsx";`,
      },
    ]
  ) {
    const rejects = findings("S14", { ...shape, ...broken });
    assert(rejects.length > 0, JSON.stringify(broken));
    assertEquals(verdict(rejects, "report"), 1);
    assertEquals(verdict(rejects, "fail"), 1);
  }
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
