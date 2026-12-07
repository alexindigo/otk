// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { uiSources } from "./analysis.ts";
import {
  inspect,
  isViewSource,
  render,
  report,
  viewSources,
} from "./state-lint.ts";

const path = "web/src/renamed/NewView.tsx";
const on = (text: string, path = "web/src/renamed/NewView.tsx") =>
  inspect(new Map([[path, text]]));

Deno.test("project settings views borrow the editor port instead of mirroring native reads", () => {
  const raw = on(
    `import {createSignal} from 'solid-js';
import type {ProjectEditSnapshot} from '@otk/protocol';
function Settings(props: {rpc: {call(key: string): Promise<ProjectEditSnapshot>}, saved: ProjectEditSnapshot}) {
  const [mirror, setMirror] = createSignal(props.saved);
  void props.rpc.call('project.settings').then(setMirror);
  return <input value={mirror().values.name} />;
}`,
    "packages/ui/features/project-settings.tsx",
  );
  assert(raw.some(({ rule }) => rule === "S1"));
  assert(raw.some(({ rule }) => rule === "S2"));
  assertEquals(
    on(
      `import type {ProjectEditor} from '@otk/client';
function Settings(props: {editor: ProjectEditor}) {
  return <input value={props.editor.state.values.name}
    onInput={(event) => props.editor.edit('name', event.currentTarget.value)} />;
}`,
      "packages/ui/features/project-settings.tsx",
    ),
    [],
  );
});

Deno.test("S8 checks operation provenance through aliases, casts and spreads", () => {
  const findings = on(
    `import {operationFailure as failure, type OperationReport} from '@otk/client';
function C(p: {value: OperationReport, label: string}) {
  const payload = p.value;
  const attrs = { title: payload.facts?.reason };
  return <section {...attrs}>{failure(new Error('hidden')) as any}{p.label}</section>;
}`,
  );
  assertEquals(
    findings.filter((d) => d.rule as string === "S8").map((d) => d.line),
    [5, 5],
  );
  assertEquals(
    on(
      `function C(p: {label: string}) { return <input aria-label={p.label} />; }`,
    ).filter((d) => d.rule as string === "S8"),
    [],
  );
});

const disclosureRule = (
  source: string,
  path = "packages/ui/components/Fixture.tsx",
) => on(source, path).filter(({ rule }) => rule === "S9");

Deno.test("S9 rejects native and generic disclosure triggers, glyphs and imperative writes", () => {
  for (
    const [source, operation] of [
      [`<details><summary>Details</summary></details>;`, "details"],
      [
        `const key = 'aria-expanded'; const attrs = {[key]: props.value}; const f = () => ({ ...attrs }); <button {...(f() as any)} />;`,
        "aria-expanded",
      ],
      [
        `function Button(p) { return <button {...p} />; } <Button aria-controls="region" />;`,
        "aria-controls",
      ],
      [
        `import {ActionButton as Run} from '@otk/ui'; const args = {expanded: true}; <Run {...args} />;`,
        "expanded",
      ],
      [
        `import Run from './ActionButton.tsx'; const params = { onToggle() {} }; <Run {...params} />;`,
        "onToggle",
      ],
      [
        `import Run from './ActionButton.tsx'; function W(p) {return <Run {...p} />;} <W expanded={true} />;`,
        "expanded",
      ],
      [
        `const glyph = () => props.open ? '[-]' : '[+]'; <span>{glyph()}</span>;`,
        "custom [+]/[-] glyph",
      ],
      [
        `const klass = ['other', {'otk-disclosure-icon': true}]; <span class={klass} />;`,
        "disclosure box class",
      ],
      [
        `export { local as DisclosureToggle }; function local() {return <span/>;}`,
        "retired disclosure export",
      ],
      [
        `const key = 'aria-expanded'; el?.setAttribute?.(key, 'true');`,
        "aria-expanded",
      ],
      [
        `const name = 'removeAttribute'; const remove = el[name]; remove?.('aria-expanded');`,
        "aria-expanded",
      ],
      [`const field = 'ariaExpanded'; el[field] = 'true';`, "ariaExpanded"],
      [
        `const attrs = { ariaExpanded: 'false' }; Object.assign(el, attrs);`,
        "ariaExpanded",
      ],
      [
        `const attrs = { popovertarget: 'menu' }; <button {...attrs} />;`,
        "popovertarget",
      ],
      [`const { togglePopover: toggle } = panel; toggle?.();`, "togglePopover"],
      [`<section popover="auto" id="x" />;`, "popover"],
      [`<button attr:aria-expanded="true" />;`, "aria-expanded"],
      [
        `import {Dynamic as Html} from '@solidjs/web'; <Html component="details" />;`,
        "Html",
      ],
    ]
  ) {
    assert(
      disclosureRule(source).some((d) => d.operation === operation),
      source,
    );
  }
});

Deno.test("S9 follows a text-only fold's write to the same visibility state", () => {
  const cases = [
    `import {createSignal as signal, Show as Region} from 'solid-js';
     function Form() {
       const [extra, write] = signal(false);
       const paint = () => extra();
       function update() { write((last) => !last); }
       const wiring = { onClick: () => update() };
       return <><button {...wiring}>Decline with feedback</button>
         <Region when={paint()}><textarea /></Region></>;
     }`,
    `import * as Solid from 'solid-js'; import * as Stores from 'solid-js/store';
     const {createStore: make} = Stores;
     const [local, update] = make({note: false});
     const key = 'note';
     const flip = () => update(key, !local[key]);
     <><button on:click={flip}>Details</button><div inert={!local.note} /></>;`,
    `let next = false;
     function flip() { next = !next; }
     <><button onClick={flip}>Extra</button>{next && <p>More</p>}</>;`,
    `import {createSignal} from 'solid-js';
     const [x, set] = createSignal(false);
     <><button onClick={() => set(true)}>Open</button>
       <section hidden={!x()}><button onClick={() => set(false)}>Close</button></section></>;`,
    `import {createSignal} from 'solid-js';
     function Button(p) {return <button onClick={() => p.change()}>More</button>;}
     const [x, write] = createSignal(false);
     const face = { change: () => write(!x()) };
     <><Button {...face} /><div hidden={!x()}/></>;`,
  ];
  for (const source of cases) {
    assert(
      disclosureRule(source).some((d) =>
        d.operation.startsWith("local reversible")
      ),
      source,
    );
  }
  assertEquals(
    disclosureRule(`import {createSignal} from 'solid-js';
    const [value, choose] = createSignal(false);
    const [hover, setHover] = createSignal(false);
    return <><button onClick={() => choose(!value())} onPointerEnter={() => setHover(true)}
      aria-pressed={value()} />
      <span hidden={!hover()}><output>{value()}</output></span></>;`),
    [],
  );
  assertEquals(
    disclosureRule(`import {createSignal, Show} from 'solid-js';
    const [pending, publish] = createSignal(false);
    async function send() {
      publish(true);
      try { await submit(); } finally { publish(false); }
    }
    return <><button onClick={() => void send()}>Send</button>
      <Show when={!pending()}><input /></Show></>;`),
    [],
  );
});

Deno.test("S9 follows direct re-exports, rejects fabricated ports and reports the staged operation", () => {
  const file = "packages/ui/components/Renamed.tsx";
  const barrel = "packages/ui/components/barrel.ts";
  const source = `import * as Ports from './barrel.ts';
    const {Fold, bind} = Ports;
    function Good() {
      const owner = bind('failureDetails', {id: 'x'});
      const attrs = {binding: owner};
      return <Fold {...attrs} hasContent={() => true} />;
    }
    function Bad(bind) {
      const owner = bind('failureDetails', {id: 'x'});
      return <Fold binding={owner as DisclosureState} />;
    }`;
  const findings = inspect(
    new Map([[file, source], [
      barrel,
      `export {BoundDisclosure as Fold, useDisclosure as bind} from './Disclosure.tsx';`,
    ]]),
  )
    .filter(({ rule }) => rule === "S9");
  assertEquals(
    findings.map((
      { path, line, column, operation },
    ) => [path, line, column, operation]),
    [[file, 10, 20, "unowned fold binding"]],
  );
  assertEquals(render(findings, 2, () => {}, "report"), 1);
  assertEquals(
    report(findings, 2).diagnostics[0].name,
    "no-hand-rolled-disclosure",
  );
  assertEquals(report(findings, 2).byRule.S9, 1);
  assertEquals(
    disclosureRule(
      `import {SurfaceDisclosure as Trigger} from './Disclosure.tsx';
    import type {TerminalBox} from '@otk/client';
    function Control(box: TerminalBox) {
      const port = {get expanded() {return box.mode === 'expanded'}, target: 'dock',
        setExpanded(next) {next ? box.expand() : box.collapse()} };
      return <Trigger mode="terminal" face="size" port={port} />;
    }`,
    ),
    [],
  );
  assertEquals(
    disclosureRule(`import {BoundDisclosure} from './Disclosure.tsx';
    import type {DisclosureState} from '@otk/client';
    function Tree() {
      type Row = { port: DisclosureState } & ({ kind: 'branch' } | {kind: 'root'});
      function RowTrigger(row: { item: Extract<Row, { kind: 'branch' }> & {depth: number} }) {
        return <BoundDisclosure binding={row.item.port} />;
      }
    }`),
    [],
  );
  for (
    const source of [
      `import {SurfaceDisclosure as Trigger} from './Disclosure.tsx';
     import {createSignal} from 'solid-js'; const [x, set] = createSignal(false);
     const port = { get expanded() { return x(); }, target: 'body', setExpanded: set };
     <Trigger {...({mode: 'terminal', port} as any)} />;`,
      `import {BoundDisclosure} from './Disclosure.tsx';
     import type {DisclosureState} from '@otk/client';
     const binding: DisclosureState = {open: () => true, set: () => {}};
     <BoundDisclosure binding={binding} />;`,
    ]
  ) {
    assert(
      disclosureRule(source).some((d) => d.operation.startsWith("unowned")),
      source,
    );
  }
});

Deno.test("S9 admits non-fold relationships and the one real Popover publication", () => {
  const picker = `import Popover from './surface/Popover.tsx';
    import {createSignal} from 'solid-js';
    function Lookup() {
      const [handle, attach] = createSignal();
      const open = () => handle()?.expanded() ?? false;
      return <Popover control={attach}>
        <input role="combobox" aria-expanded={open() ? 'true' : 'false'} aria-controls="results" />
        <div id="results" role="listbox" />
      </Popover>;
    }`;
  assertEquals(disclosureRule(picker), []);
  assert(
    disclosureRule(
      picker.replace("control={attach}", "onOpen={() => attach(true)}"),
    ).length > 0,
  );
  assert(
    disclosureRule(picker.replace("'./surface/Popover.tsx'", "'./fake.tsx'"))
      .length > 0,
  );
  assertEquals(
    disclosureRule(`
    <><button role="tab" aria-controls="panel" aria-selected={active()} onClick={select} />
      <div role="scrollbar" aria-controls="viewport" aria-valuenow={position()} />
      <a href="/resource" aria-describedby="help">Resource</a>
      <span role="tooltip" id="help">Help</span><dialog open={modal()} /></>;
    const bar = document.createElement('div');
    bar.setAttribute('role', 'scrollbar'); bar.setAttribute('aria-controls', 'output');`),
    [],
  );
  assertEquals(
    disclosureRule(
      `function DisclosureButton() {
    return <button aria-expanded="true" popovertarget="panel" />;
  }`,
      "packages/ui/components/Disclosure.tsx",
    ),
    [],
  );
  assert(
    disclosureRule(
      `function NotDisclosureButton() {
    return <button aria-expanded="true" />;
  }`,
      "packages/ui/components/Disclosure.tsx",
    ).length > 0,
  );
  assertEquals(
    disclosureRule(
      `function useDisclosure() { return registry.bind(); }
    export default function Disclosure() { const binding = useDisclosure();
      return <BoundDisclosure binding={binding} />; }
    function BoundDisclosure(props) { return props.children; }
  `,
      "packages/ui/components/Disclosure.tsx",
    ),
    [],
  );
});

Deno.test("S9 proves shared search input bindings at each caller", () => {
  const root = "packages/ui/components/";
  const field = `${root}SearchField.tsx`;
  const lookup = `${root}Lookup.tsx`;
  const input = `export default function SearchField(props) {
    return <input
      role={props.combobox ? "combobox" : undefined}
      aria-controls={props.combobox?.controls}
      aria-activedescendant={props.combobox?.active}
      aria-expanded={props.combobox
        ? props.combobox.expanded ? "true" : "false"
        : undefined}
      aria-autocomplete={props.combobox ? "list" : undefined}
    />;
  }`;
  const owner = `import { createSignal, createUniqueId } from "solid-js";
    import Popover from "./surface/Popover.tsx";
    import LookupInput from "./lookup-input.ts";
    import VirtualList from "./VirtualList.tsx";
    export default function Lookup() {
      const [handle, bind] = createSignal();
      const opened = () => handle()?.expanded() ?? false;
      const id = createUniqueId();
      return <Popover control={(control) => { bind(control); }}>
        <LookupInput combobox={{ controls: id, expanded: opened() }} />
        <VirtualList id={id} listRole="listbox" />
      </Popover>;
    }
    export const plain = <LookupInput />;`;
  function findings(caller: string, leaf = input) {
    return inspect(
      new Map([
        [field, leaf],
        [lookup, caller],
        [
          `${root}lookup-input.ts`,
          'export { default } from "./SearchField.tsx";',
        ],
      ]),
    ).filter(({ rule }) => rule === "S9");
  }

  assertEquals(findings(owner), []);
  assertEquals(
    findings(
      owner.replace(
        'listRole="listbox"',
        'listRole="listbox" role={() => "item"}',
      ),
    ),
    [],
  );
  assertEquals(
    findings(
      owner.replace(
        "return <Popover control={(control)",
        "const port = { controls: id, get expanded() { return opened(); } }; return <Popover control={(control)",
      ).replace(
        "combobox={{ controls: id, expanded: opened() }}",
        "combobox={port}",
      ),
    ),
    [],
  );
  const mirror = `${owner}
    export function MirroredLookup() {
      const [, bind] = createSignal();
      const [mirror, setMirror] = createSignal(false);
      const id = createUniqueId();
      return <Popover control={bind}
        onOpen={() => setMirror(true)} onClose={() => setMirror(false)}>
        <LookupInput combobox={{ controls: id, expanded: mirror() }} />
        <div id={id} role="listbox" />
      </Popover>;
    }`;
  assert(
    findings(mirror).some(({ path, operation }) =>
      path === lookup && operation === "unowned search combobox"
    ),
  );
  for (
    const mutant of [
      owner.replace("controls: id", 'controls: "other"'),
      owner.replace("control={(control)", "onOpen={(control)"),
      owner.replace(
        "return <Popover",
        "bind({expanded: () => true}); return <Popover",
      ),
      owner.replace(
        '<VirtualList id={id} listRole="listbox" />',
        '<Popover><div id={id} role="listbox" /></Popover>',
      ),
      owner.replace('listRole="listbox"', 'listRole="listbox" listRole="menu"'),
      owner.replace(
        'listRole="listbox"',
        'listRole="listbox" /><div id={id} role="listbox"',
      ),
      owner.replace(
        '<VirtualList id={id} listRole="listbox" />',
        '<Unknown id={id} role="listbox" />',
      ),
      owner.replace(
        "<LookupInput combobox=",
        "<LookupInput {...unknown} combobox=",
      ),
      owner + "\nconst escaped = register(LookupInput);",
      owner.replace(
        "<LookupInput combobox=",
        '<LookupInput role="button" combobox=',
      ),
      owner.replace(
        "return <Popover",
        "const port = { controls: id, expanded: opened() }; return <Popover",
      )
        .replace(
          "combobox={{ controls: id, expanded: opened() }}",
          "combobox={port}",
        ),
      owner.replace(
        "const id = createUniqueId();",
        "const id = createUniqueId(); const [other, bindOther] = createSignal();",
      )
        .replace(
          "expanded: opened()",
          "expanded: other()?.expanded() ?? false",
        ) +
      "\n<Popover control={bindOther} />;",
    ]
  ) {
    assert(findings(mutant).some(({ path }) => path === lookup), mutant);
  }
  assert(
    findings(
      owner,
      input.replace('props.combobox.expanded ? "true" : "false"', '"true"'),
    )
      .some(({ path }) => path === field),
  );
  assert(
    findings(owner.replace("./lookup-input.ts", "./lookalike.ts")).some((
      { path },
    ) => path === field),
  );
});

Deno.test("S9 rejects a second body choice even alongside a genuine surface owner", () => {
  const terminal =
    `import {SurfaceDisclosure as Trigger} from './Disclosure.tsx';
    import {createSignal} from 'solid-js';
    import type {TerminalBox} from '@otk/client';
    function C(box: TerminalBox, other: TerminalBox) {
      const [copy] = createSignal(box.mode === 'expanded');
      return <Trigger mode="terminal" port={{target: 'dock',
        get expanded() { return READ; }, setExpanded(next) { RECEIVER.setVisible(next); }}} />;
    }`;
  for (
    const source of [
      terminal.replace("READ", "copy() || box.mode === 'expanded'").replace(
        "RECEIVER",
        "box",
      ),
      terminal.replace("READ", "box.mode === 'expanded'").replace(
        "RECEIVER",
        "other",
      ),
    ]
  ) {
    assert(
      disclosureRule(source).some((d) =>
        d.operation === "unowned surface port"
      ),
      source,
    );
  }
  const popup = `import Popover from './surface/Popover.tsx';
    import {createSignal, Show} from 'solid-js';
    const [ready, publish] = createSignal(false);
    <Popover onOpen={() => publish(true)} onClose={() => publish(false)}>
      <Show when={ready()}><div /></Show>
    </Popover>;`;
  assertEquals(disclosureRule(popup).length, 2);
});

Deno.test("S8 blocks raw exceptions in labels and imperative writes", () => {
  const findings = on(`function C(element: HTMLElement) {
  try { run(); } catch (cause) {
    const raw = (cause as Error).message;
    element.setAttribute('aria-label', raw);
    return <span title={raw} aria-label="Status">{raw}</span>;
  }
}`);
  assertEquals(findings.filter((d) => d.rule === "S8").map((d) => d.line), [
    4,
    5,
    5,
  ]);
});

Deno.test("S8 rejects additional delivery endpoints", () => {
  const findings = on(`import {type NotificationHub} from '@otk/client';
import Card from './surface/Toast.tsx';
function C(hub: NotificationHub) {
  const BrowserNotice = globalThis.Notification;
  new BrowserNotice('failure');
  hub.registerChannel({id: 'alternate'});
  return <Card />;
}`);
  assertEquals(findings.filter((d) => d.rule === "S8").map((d) => d.line), [
    5,
    6,
    7,
  ]);
});

Deno.test("S8 accepts neutral and owned record projections, not cast operation copy", () => {
  const findings = on(
    `import {type OperationReport, type Feedback} from '@otk/client';
function View(p: {report: OperationReport, nativeRecord: Feedback, field: string}) {
  const exact = p.report.facts?.reason;
  return <>
    <Record feedback={p.nativeRecord} />
    <Field validation={p.field} />
    <p role="status">{p.report ? 'Unavailable' : 'Ready'}</p>
    <Record feedback={exact as unknown as Feedback} placement="record" />
    <Field validation={exact} />
  </>;
}`,
  );
  const violations = findings.filter((d) => d.rule === "S8");
  assertEquals(violations.map((d) => d.line), [8, 9]);
  assertEquals(render(violations, 1, () => {}, "report"), 1);
  assertEquals(render([], 1, () => {}, "report"), 0);
});

Deno.test("S8 does not trust a counterfeit OS adapter name", () => {
  const findings = on(
    `export function registerOsChannel() { new Notification('outside its adapter'); }`,
  );
  assertEquals(findings.filter((d) => d.rule === "S8").length, 1);
});

Deno.test("S8 rejects sending rendered details as the operation diagnostic cause", () => {
  const path = "packages/ui/shell/notifications.ts";
  const source = `
    import { reportOperationDiagnostic as send } from "@otk/client";
    import type { OperationReport } from "@otk/client";
    export function applicationNotifications() {
      const report = (value: OperationReport) => {
        const shown = { value: {} as never, details: 'Fallback copy' };
        const publish = send;
        publish(shown.value, shown.details);
      };
      return report;
    }
  `;
  assertEquals(
    inspect(new Map([[path, source]])).filter((d) => d.rule === "S8")
      .map((d) => d.line),
    [8],
  );
});
function rejects(
  rule: string,
  text: string,
  line: number,
  column: number,
  file = path,
) {
  const got = on(text, file).filter((d) => d.rule === rule);
  assert(
    got.some((d) => d.path === file && d.line === line && d.column === column),
    JSON.stringify(got),
  );
}

Deno.test("S1 follows Solid constructors, JSX state sinks and resync writes, not local gestures", () => {
  rejects(
    "S1",
    `import {createSignal as cell} from 'solid-js';
function Prompt(input: { readonly draft: string }) {
  const [text, set] = cell(input.draft);
  return <textarea value={text()} onInput={e => set(e.currentTarget.value)} />;
}`,
    3,
    9,
  );
  rejects(
    "S1",
    `import * as solid from 'solid-js';
const key = 'createStore'; const { [key]: store } = solid;
function Panel(input: { selection: string }) {
  const [state, refresh] = store({selection: ''});
  solid.createEffect(() => refresh({selection: input.selection}));
  return <Child selection={state.selection} />;
}`,
    4,
    9,
  );
  assertEquals(
    on(`import {createSignal, createMemo} from 'solid-js';
function C(input: { readonly draft: string; readonly onInput: (v: string) => void }) {
  const [hover, show] = createSignal(false);
  const source = createMemo(() => input.draft);
  return <input class={hover() ? 'in' : 'out'} onMouseEnter={() => show(true)}
    value={source()} onInput={e => input.onInput(e.currentTarget.value)} />;
}`),
    [],
  );
});

Deno.test("S2 detects computed and aliased evidence, not neutral public ports or local homonyms", () => {
  rejects(
    "S2",
    `const key = 'fetch';
const { [key]: load } = globalThis;
load?.('/api/health');`,
    3,
    1,
  );
  rejects(
    "S2",
    `import type { IndexMetadata as Raw } from '@otk/protocol';
function derive(meta: Raw) {
  const source = meta; return source?.['status'];
}`,
    3,
    31,
  );
  rejects(
    "S2",
    `export type { Thing } from '../../../core/index/wire.ts';`,
    1,
    1,
  );
  rejects(
    "S2",
    `const spec = '@opencode/client';
import(spec);`,
    2,
    1,
  );
  rejects(
    "S2",
    `import type { SidecarConnection as Port } from '@otk/client';
function preview(connection: Port) {
  const { call: raw } = connection.rpc;
  return raw?.('file.preview', {});
}`,
    4,
    10,
  );
  assertEquals(
    on(`import type { Activity } from '@otk/protocol';
function paint(input: Activity, window: { fetch: () => void }) {
  window.fetch(); return input.status === 'idle';
}
function Widget(props: { onReload: () => void }) { return <button onClick={props.onReload}/>; }`),
    [],
  );
});

Deno.test("S3 follows direct callbacks and listeners, leaves native dialogs to D54", () => {
  rejects(
    "S3",
    `let node: HTMLButtonElement;
function act() { node['disabled'] = true; }
const forward = act;
const tuple = [forward, 1];
<button ref={node} on:click={tuple} />;`,
    2,
    18,
  );
  rejects(
    "S3",
    `function mutate() { document.body.classList.add('closed'); }
document.addEventListener('click', mutate);`,
    1,
    21,
  );
  rejects(
    "S3",
    `function render(input: { draft: { text: string } }) {
  const owner = { dismiss: () => { input.draft.text = ''; } };
  return <button onClick={() => { input.draft.text = ''; owner.dismiss(); }} />;
}`,
    3,
    35,
  );
  assertEquals(
    on(`function Row(props: { confirm: () => void }) {
    return <button onClick={e => { e.preventDefault(); props.confirm(); }} />;
  }`),
    [],
  );
  assertEquals(
    on(`const ask = window.confirm; <button onClick={() => ask('ok')} />;`),
    [],
  );
});

Deno.test("S4 rejects distinct semantic derivations and lets owner projections render", () => {
  rejects(
    "S4",
    `function Welcome(props: { sessions: string[] }) {
  return <Show when={props.sessions.length} fallback={<p>No sessions yet</p>}/>;
}`,
    2,
    22,
  );
  rejects(
    "S4",
    `const hero = <Show when={props.selection} fallback={<p>Start a new session</p>} />;`,
    1,
    26,
  );
  rejects(
    "S4",
    `const view = <MessageFooter><For each={frame.replySources}>{chip}</For></MessageFooter>;`,
    1,
    40,
  );
  rejects(
    "S4",
    `const view = <For each={props.rows.filter(row => row.status === 'working')}>{item}</For>;`,
    1,
    25,
  );
  rejects(
    "S4",
    `const view = <Stats count={props.sessions.filter(row => row.unseen).length} />;`,
    1,
    28,
  );
  rejects(
    "S4",
    `const value = () => now() - run.start;
<TimeText time={value()} />;`,
    1,
    21,
  );
  rejects(
    "S4",
    `const ordered = () => runs.toSorted((a,b) => a.start - b.start);
<WorkRunList runs={ordered()} />;`,
    1,
    23,
  );
  rejects(
    "S4",
    `const verdict = failures.some(f => f.status === 'failed');
<WorkStrip failures={verdict} />;`,
    1,
    17,
  );
  rejects(
    "S4",
    `function sidebarTimer() { return 'visit'; }
<SidebarTimer value={sidebarTimer()} />;`,
    2,
    22,
  );
  assertEquals(
    on(`import {sidebarTimer as publish} from '@otk/client';
function View(props: { readonly state: 'loading' | 'items' | 'empty' | 'unavailable' }) {
  return <Show when={props.state === 'empty'}><p>No sessions yet</p></Show>;
}
<MessageFooter><For each={model.summary}>{chip}</For></MessageFooter>;
<For each={props.rows.filter(row => row.title.includes(query()))}>{item}</For>;
<TimeText time={props.model.time} />;
<SidebarTimer value={publish(props.status, props.start, props.now)} />;`),
    [],
  );
});

Deno.test("S5 reports measured layout outside exact capability sites", () => {
  rejects(
    "S5",
    `const key = 'getBoundingClientRect';
const {width} = root[key]?.();
<Show when={width > 320} />;`,
    2,
    17,
  );
  rejects(
    "S5",
    `const { ResizeObserver: Watch } = window;
const resize = new Watch(() => sync());`,
    2,
    16,
  );
  assertEquals(
    on(
      `function measure() { return root.getBoundingClientRect().width; }`,
      "packages/ui/components/OverflowRow.tsx",
    ),
    [],
  );
  rejects(
    "S5",
    `function measure() { return root.getBoundingClientRect().width; }`,
    1,
    29,
    "packages/ui/components/renamed/OverflowRow.tsx",
  );
  assertEquals(
    on(
      `function f(ResizeObserver: new () => unknown) { return new ResizeObserver(); }
<OverflowRow items={props.rows}/>;`,
    ),
    [],
  );
});

Deno.test("S6 recognizes browser scheduling by lexical identity, with cleanup at named owners", () => {
  rejects(
    "S6",
    `const browser = self; const name = 'setTimeout';
const { [name]: later } = browser;
later?.(() => setOpen(false));`,
    3,
    1,
  );
  rejects(
    "S6",
    `const root = document.body;
const { ['addEventListener']: listen } = root;
listen('scroll', refresh);`,
    3,
    1,
  );
  rejects(
    "S6",
    `const later = globalThis.queueMicrotask; later(refresh);`,
    1,
    42,
  );
  assertEquals(
    on(
      `function f(window: { setInterval: () => void }) { window.setInterval(); }
function paint(requestAnimationFrame: () => void) { requestAnimationFrame(); }
const setTimeout = () => {}; setTimeout();
resources.subscribe(rerender); <button onClick={props.onToggle}/>;`,
    ),
    [],
  );
  const scroll = `function ScrollRegion() {
  const token = setTimeout(refresh, 10);
  onCleanup(() => clearTimeout(token));
}`;
  assertEquals(on(scroll, "packages/ui/components/ScrollRegion.tsx"), []);
  rejects(
    "S6",
    scroll.replace(
      "onCleanup(() => clearTimeout(token));",
      "if (false) clearTimeout(token);",
    ),
    2,
    17,
    "packages/ui/components/ScrollRegion.tsx",
  );
});

Deno.test("S7 follows typed notice cells, JSX notice refs and setter forwarding", () => {
  rejects(
    "S7",
    `import {createSignal as signal} from 'solid-js';
const [activationNotice, set] = signal<string>();
const write = set;
<Show when={activationNotice()}><ComposerNotice onDismiss={write}/></Show>;`,
    4,
    49,
  );
  rejects(
    "S7",
    `let n: HTMLDivElement;
<div role='alert' ref={n} />;
const key = 'hidden';
function hide() { n[key] = true; }`,
    4,
    19,
  );
  rejects(
    "S7",
    `let popup: HTMLElement;
<div data-command-notice ref={popup} />;
popup.showPopover();`,
    3,
    1,
  );
  assertEquals(
    on(
      `function Notice(props: { readonly notice: unknown; onDismiss: () => void }) {
  return <Show when={props.notice}><ComposerNotice onDismiss={props.onDismiss}/></Show>;
}
function dismiss(v: { onDismiss: () => void }) { v.onDismiss(); }`,
    ).filter(({ rule }) => rule === "S7"),
    [],
  );
});

Deno.test("navigation views consume typed list and browser-effect ports", () => {
  const diagnostics = inspect(
    new Map([[
      "packages/ui/example.tsx",
      `import type { CollectionState, ListInteraction } from "@otk/client";
     import type { ListPickerControl } from "./components/ListPicker.tsx";
     import { Show } from "solid-js";
     function Sessions(props: { readonly state: CollectionState; list: ListInteraction;
       picker: ListPickerControl; row: HTMLElement; onDisclosure(open: boolean): void }) {
       return <><Show when={props.state === 'empty'}><p>No matching sessions</p></Show>
         <input value={props.list.query} onInput={e => props.list.search(e.currentTarget.value)} />
         <button onClick={() => props.onDisclosure(true)}>Expand</button>
         <button onClick={() => props.picker.open({ bottomRight: props.row, origin: props.row })}>Move</button></>;
     }`,
    ]]),
  );
  assertEquals(diagnostics, []);
});

Deno.test("new/renamed helpers and direct re-exports cannot hide the state constructor", () => {
  const helper = "packages/ui/features/renamed/wiring.mts";
  const good =
    `export const cell = (input: unknown) => [() => input, () => {}];`;
  const bad = `export {createSignal as cell} from 'solid-js';`;
  const sources = new Map([
    [helper, bad],
    [
      "packages/ui/features/bridge.ts",
      `import {cell as original} from './renamed/wiring.mts'; export {original as setup};`,
    ],
    [
      "packages/ui/features/View.tsx",
      `import * as view from './bridge.ts';
      function Panel(input: { readonly selection: string }) {
        const { setup: keep } = view; const [selection] = keep(input.selection);
        return <Tab selection={selection()} />;
      }`,
    ],
    ["packages/ui/tests/ignored.tsx", "not parsed @"],
    ["packages/ui/terminal/ghostty/vendor/ignored.js", "not parsed @"],
  ]);
  assertEquals(inspect(sources).map((d) => d.rule), ["S1"]);
  sources.set(helper, good);
  assertEquals(inspect(sources), []);
  assertThrows(() => on("const x = ;"), SyntaxError);
});

Deno.test("report and fail use identical stable diagnostics", () => {
  const diagnostics = on("setTimeout(update);\nrequestAnimationFrame(paint);");
  const output: string[] = [];
  assertEquals(
    render(diagnostics, 1, (line) => output.push(line), "report"),
    0,
  );
  const blocking: string[] = [];
  assertEquals(
    render(diagnostics, 1, (line) => blocking.push(line), "fail"),
    1,
  );
  assertEquals(output.slice(0, -1), blocking.slice(0, -1));
  assert(output[0].startsWith(`${path}:1:1: [S6] `));
  assertEquals(report(diagnostics, 1).byRule.S6, 2);
  assertEquals(render([], 1, () => {}, "fail"), 0);
});

Deno.test("state lint scans the same production JS/TS inventory in G0 and the CLI", async () => {
  const files = await viewSources();
  const expected = [...(await uiSources()).keys()].filter(isViewSource).sort();
  assertEquals([...files.keys()].filter(isViewSource).sort(), expected);
  assert(files.has("packages/ui/components/Prompt.css"));
  assert(files.has("web/src/main.tsx"));
  assert(files.has("packages/ui/state/shell.ts"));
  assert(files.has("packages/ui/terminal/ghostty/surface.ts"));
  assertEquals(render(inspect(files), files.size), 0);
});
