// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch } from "@std/assert";
import { inspect, render, report, verdict, viewSources } from "./state-lint.ts";

const path = "packages/ui/components/visual-fixture.tsx";
const modules = [
  [
    "packages/ui/components/visual-barrel.ts",
    'export { default as Rail } from "./DotRail.tsx";',
  ],
] as const;
const scan = (source: string) =>
  inspect(new Map([...modules, [path, source]])).filter(({ rule }) =>
    rule === "S13"
  );

Deno.test("S13 admits a real reachability publication and guarded connection/Work facts", () => {
  assertEquals(
    scan(`import { Show as When } from "solid-js";
import type { ServerCheck, ConnectionInput } from "@otk/client";
import type { WorkExtent } from "./work-log.ts";
import Light from "./ConnectionLight.tsx";
import * as paint from "./visual-barrel.ts";
import Axis from "./WorkTimeBar.tsx";
export function Notice(props: { check: ServerCheck; connection?: ConnectionInput; extent?: WorkExtent }) {
  const { check } = props;
  return <><paint.Rail variant="check" check={check} />
    <When when={props.connection}>{(fact) => <Light connection={fact()} />}</When>
    {props.extent && <Axis extent={props.extent} />}</>;
}`),
    [],
  );
});

Deno.test("S13 rejects an always-painted fallback through re-exports in both modes", () => {
  const issues = scan(`import { Rail as Signal } from "./visual-barrel.ts";
import type { ServerCheck } from "@otk/client";
type Updated = {kind: "updated"};
const Notice = (props: { check: ServerCheck | Updated }) => {
  const checking = () => props.check.kind === "checking";
  const waiting = () => props.check.kind === "waiting" ? props.check : undefined;
  return <Signal variant="check" state={checking() ? "running" : "idle"} charge={waiting()} />;
};`);
  assertEquals(issues.map(({ path, line, rule }) => [path, line, rule]), [[
    path,
    7,
    "S13",
  ]]);
  assertEquals(report(issues, 2).diagnostics.map(({ name }) => name), [
    "no-unbound-visual",
  ]);
  assertEquals(verdict(issues, "report"), 1);
  assertEquals(verdict(issues, "fail"), 1);
  const lines: string[] = [];
  assertEquals(render(issues, 2, (line) => lines.push(line)), 1);
  assertEquals(lines[0].startsWith(`${path}:7:10: [S13]`), true);
});

Deno.test("S13 rejects optional inputs, fabricated facts, unconditional eligibility and shadowed witnesses", () => {
  const issues = scan(`import { Show as Gate } from "solid-js";
import type { ServerCheck, ConnectionInput } from "@otk/client";
import type { WorkExtent } from "./work-log.ts";
import Light from "./ConnectionLight.tsx";
import Axis from "./WorkTimeBar.tsx";
import Boundary from "./Boundary.tsx";
import DotRail from "./DotRail.tsx";
import { DotSignal } from "./LiveLink.tsx";
function Bad(props: { extent?: WorkExtent; connection?: ConnectionInput; check?: ServerCheck }) {
  const original = Gate;
  const Gate = (p: { children: unknown }) => p.children;
  return <>
    <Light />
    <Axis extent={props.extent} />
    <DotRail state="running" sweep />
    <DotSignal field moving={false} />
    <DotRail variant="check" check={{ kind: "back", attempts: 0 } as ServerCheck} />
    <Boundary hasDetails={() => true} details={() => undefined} />
    <Gate when={props.connection}><Light connection={props.connection} /></Gate>
    <original when={props.extent}><Axis extent={props.extent} /></original>
  </>;
}`);
  assertEquals(issues.map(({ line }) => line), [
    13,
    14,
    15,
    16,
    17,
    18,
    19,
    20,
  ]);
});

Deno.test("S13 rejects a server readout panel that survives when its slots disappear", () => {
  const issues = scan(`import { Show as When } from "solid-js";
import type { ServerCheck } from "@otk/client";
import { Rail as Signal } from "./visual-barrel.ts";
export function Card(props: { check?: ServerCheck; required: boolean }) {
  return <When when={props.check} fallback={
    <div class="otk-server-check-screen">
      <p class="otk-server-check-readout">
        <When when={props.required}><span>This page can't reconnect yet.</span></When>
        <span class="otk-server-check-count" />
      </p>
    </div>
  }>{(check) => <div class="otk-server-check-screen"><Signal variant="check" check={check()} /></div>}</When>;
}
export function UnguardedPanel(props: { check?: ServerCheck }) {
  return <div class="otk-server-check-screen">
    <When when={props.check}>{(check) => <Signal variant="check" check={check()} />}</When>
  </div>;
}`);
  assertEquals(issues.map(({ line }) => line), [6, 15]);
  assertMatch(issues[0].operation, /readout panel/i);
  assertEquals(verdict(issues, "report"), 1);
});

Deno.test("S13 accepts takeovers bound to the published request, not paint defaults", () => {
  const source = `import type { FormRequest } from "@otk/protocol";
import Header from "./TakeoverHeader.tsx";
import { Rail } from "./visual-barrel.ts";
function Form(props: { request: FormRequest }) {
  return <><Header request={props.request} /><Rail variant="arrival" request={props.request} /></>;
}`;
  assertEquals(scan(source), []);
  assertEquals(
    scan(source.replaceAll("request={props.request}", 'request={"form"}'))
      .map(({ operation }) => operation),
    ["Takeover header", "DotRail"],
  );
});

Deno.test("S13 admits only the two still-pending visual sites", async () => {
  const tree = await viewSources();
  const findings = () => inspect(tree).filter(({ rule }) => rule === "S13");
  assertEquals(findings(), []);
  const hero = "packages/ui/components/PaneHero.tsx";
  const header = "packages/ui/components/TakeoverHeader.tsx";
  const work = "packages/ui/components/WorkRunList.tsx";
  tree.set(
    hero,
    tree.get(hero)!.replace(
      'moving={props.signal === "loading"}',
      "moving={false}",
    ),
  );
  tree.set(
    header,
    tree.get(header)!.replace('variant="arrival"', 'state="running" sweep'),
  );
  tree.set(
    work,
    tree.get(work)!.replace("extent={timing()?.extent}", "extent={undefined}"),
  );
  assertEquals(findings().map(({ path }) => path), [hero, header, work]);
});
